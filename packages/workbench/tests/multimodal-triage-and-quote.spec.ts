import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { ContentBlock, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { LarkBotConfigSchema, type InboundLarkMessage, type LarkBotTransport } from '@workmate/channel-lark'
import { InboundPayloadHydrator } from '../src/inbound/payload-hydrator.js'
import type { QueuedWorkerTurnItem } from '../src/inbound/turn-state-registry.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { InboundMediaCache } from '../src/media-intake.js'
import { LarkBridgeManager } from '../src/bridge-manager.js'
import { LarkBridgeStore } from '../src/store.js'

const tempDirs: string[] = []
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00])

function makeTempDir(prefix = 'dsh-lark-mm-triage-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

function makeTriageChunks(args: Record<string, unknown>): StreamChunk[] {
  return [
    {
      type: 'block-end',
      index: 0,
      block: {
        type: 'tool-call',
        id: 'tc_1' as never,
        name: 'route_message',
        arguments: JSON.stringify(args),
      },
    } as unknown as StreamChunk,
    { type: 'finish', reason: { kind: 'stop' } } as unknown as StreamChunk,
  ]
}

function createMultimodalMockCtx(options: {
  readonly inputModalities?: readonly ('text' | 'image')[]
  readonly triageDecision: (req: {
    readonly messages: ReadonlyArray<{ readonly content: readonly ContentBlock[] }>
  }) => Record<string, unknown>
}) {
  const listeners = new Set<(session: Session, event: SessionEvent) => void>()
  const llmRequests: Array<{ readonly messages: ReadonlyArray<{ readonly content: readonly ContentBlock[] }> }> = []
  const workerContentBlocks: Array<readonly ContentBlock[]> = []
  const savedAttachments: Array<{ readonly mediaType: string; readonly name?: string; readonly bytes: number }> = []
  const persistedTriageUserContents: Array<readonly ContentBlock[]> = []

  const emit = (session: Session, event: SessionEvent) => {
    for (const fn of [...listeners]) fn(session, event)
  }

  let attSeq = 0
  let turnSeq = 0

  const ctx = {
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    get: (key: string) => {
      if (key === 'workspaceRegistry') {
        return {
          list: () => [],
          create: async (_cwd: string, title?: string) => ({
            id: 'ws-mm',
            title: title ?? 'demo',
            cwd: '/tmp',
            sessionIds: [],
            attachSession: vi.fn().mockResolvedValue(undefined),
            setTitle: vi.fn().mockResolvedValue(undefined),
          }),
          archivedSessionIds: [],
          archiveSession: async () => true,
        }
      }
      if (key === 'attachments') {
        return {
          saveImage: vi.fn(
            async (input: { data: Uint8Array; mediaType: string; name?: string }) => {
              savedAttachments.push({
                mediaType: input.mediaType,
                ...(input.name ? { name: input.name } : {}),
                bytes: input.data.byteLength,
              })
              return {
                attachmentId: `sha256:att_${++attSeq}`,
                mediaType: input.mediaType,
                bytes: input.data.byteLength,
                width: 640,
                height: 480,
                ...(input.name ? { name: input.name } : {}),
              }
            },
          ),
        }
      }
      if (key === 'sessionPersistence') {
        return {
          create: async () => ({
            append: async (events: readonly SessionEvent[]) => {
              for (const ev of events) {
                if (ev.type === 'user/message') {
                  const data = ev.data as { content?: readonly ContentBlock[] }
                  if (data.content) persistedTriageUserContents.push(data.content)
                }
              }
            },
            flush: async () => {},
            close: async () => {},
          }),
        }
      }
      return undefined
    },
    inject: vi.fn(),
    effect: () => () => {},
    on: (name: string, fn: (session: Session, event: SessionEvent) => void) => {
      if (name === 'session/event') listeners.add(fn)
      return () => {
        listeners.delete(fn)
      }
    },
    llm: {
      listProviders: () => [{ id: 'mock-native', name: 'Mock Native' }],
      listModels: async () => [{ id: 'mock-vision', name: 'Mock Vision' }],
      resolveModelInfo: async () => ({
        provider: 'mock-native',
        id: 'mock-vision',
        name: 'Mock Vision',
        ...(options.inputModalities ? { inputModalities: options.inputModalities } : {}),
      }),
      stream: (req: { messages: ReadonlyArray<{ content: readonly ContentBlock[] }> }) => {
        llmRequests.push(req)
        const chunks = makeTriageChunks(options.triageDecision(req))
        return {
          async *[Symbol.asyncIterator]() {
            for (const c of chunks) yield c
          },
        }
      },
    },
    sessions: { get: () => undefined },
    agents: {
      listPresets: () => [{ id: 'standard', name: 'Standard', defaultModel: 'mock-vision' }],
      get: () => undefined,
      create: async (opts: { sessionId: string; meta: { cwd: string; agentPreset: string } }) => {
        const session = {
          id: opts.sessionId,
          header: { cwd: opts.meta.cwd, agentPreset: opts.meta.agentPreset },
          snapshotEvents: () => [],
        } as unknown as Session
        const agent = {
          session,
          cancel: vi.fn(),
          followup: (userMsg: { id?: string; content: readonly ContentBlock[] }) => {
            const turn = ++turnSeq
            workerContentBlocks.push(userMsg.content)
            queueMicrotask(() => {
              emit(session, { type: 'turn/start', data: { turn } } as unknown as SessionEvent)
              emit(session, {
                type: 'user/message',
                data: { id: userMsg.id, turn },
              } as unknown as SessionEvent)
              emit(session, {
                type: 'assistant/message',
                data: {
                  turn,
                  message: { role: 'assistant', content: [{ type: 'text', text: '主运行时已处理' }] },
                },
              } as unknown as SessionEvent)
              emit(session, {
                type: 'turn/end',
                data: { turn, reason: { kind: 'completed' } },
              } as unknown as SessionEvent)
            })
          },
        }
        return { agent, dispose: async () => {} }
      },
    },
  } as unknown as Context

  return { ctx, llmRequests, workerContentBlocks, savedAttachments, persistedTriageUserContents }
}

function makeMsg(overrides: Partial<InboundLarkMessage> = {}): InboundLarkMessage {
  return {
    botId: 'bot-mm',
    larkAppId: 'cli_mm_1',
    botOpenId: 'ou_bot_mm',
    messageId: 'om_msg_1',
    chatId: 'oc_mm_chat',
    chatType: 'group',
    msgType: 'image',
    senderOpenId: 'ou_user_1',
    senderType: 'user',
    text: '',
    rawContent: '{"image_key":"img_1"}',
    mentions: [],
    imageKeys: ['img_1'],
    createTimeMs: Date.now(),
    ...overrides,
  }
}

describe('Multimodal triage, DSH ImageAttachmentRef admission & quoted message auto-prefetch', () => {
  it('filters meme images via vision-capable triage and reuses cached DSH ImageAttachmentRef on handoff without double download', async () => {
    const dir = makeTempDir()
    const store = new LarkBridgeStore(dir)
    let mode: 'silent' | 'handoff' = 'silent'
    const runtime = createMultimodalMockCtx({
      inputModalities: ['text', 'image'],
      triageDecision: () =>
        mode === 'silent'
          ? { action: 'silent', reason: '群内表情包闲聊，静默跳过' }
          : { action: 'handoff', reason: '生产接口报错截图，转交主运行时' },
    })
    const manager = new LarkBridgeManager(
      runtime.ctx,
      {
        dataDir: dir,
        publicBaseUrl: 'http://127.0.0.1:3880',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 200,
        autoInstallCliAndSkill: false,
      },
      store,
    )

    store.upsertBot({
      id: 'bot-mm',
      name: 'VisionBot',
      larkAppId: 'cli_mm_1',
      larkAppSecret: 'mock-secret',
      defaultWorkingDir: dir,
      agentPreset: 'standard',
      receivedReactionEmoji: 'NONE',
      router: {
        enabled: true,
        provider: 'mock-native',
        model: 'mock-vision',
        scope: 'passive_only',
        maxTriageImages: 5,
      },
    })
    store.upsertGroup({
      botId: 'bot-mm',
      chatId: 'oc_mm_chat',
      chatName: '多模态群',
      enabled: true,
      listener: {
        enabled: true,
        name: '监听所有消息',
        prompt: '排查问题时介入，表情包静默',
        msgTypes: ['text', 'post', 'interactive', 'image'],
      },
    })

    const downloadResourceBuffer = vi.fn().mockResolvedValue(JPEG_BYTES)
    const sendReply = vi.fn().mockResolvedValue({ messageId: 'om_reply_1' })
    const transport = {
      state: { botOpenId: 'ou_bot_mm', connected: true },
      addReaction: vi.fn().mockResolvedValue(undefined),
      removeReaction: vi.fn().mockResolvedValue(undefined),
      sendReply,
      downloadResourceBuffer,
    } as unknown as LarkBotTransport

    // 1. Meme image -> vision triage sees ImageBlock and returns silent -> main runtime NOT invoked
    mode = 'silent'
    await manager.inbound.handleInbound('bot-mm', transport, makeMsg({ messageId: 'om_meme_1', imageKeys: ['img_meme'] }))

    expect(runtime.llmRequests).toHaveLength(1)
    const firstTriageBlocks = runtime.llmRequests[0]!.messages[0]!.content
    expect(firstTriageBlocks).toHaveLength(2)
    expect(firstTriageBlocks[1]).toMatchObject({
      type: 'image',
      attachment: { attachmentId: 'sha256:att_1', mediaType: 'image/jpeg' },
    })
    expect(runtime.persistedTriageUserContents[0]).toHaveLength(2)
    expect(runtime.workerContentBlocks).toHaveLength(0)
    expect(sendReply).not.toHaveBeenCalled()

    // 2. Error screenshot -> vision triage returns handoff -> main runtime reuses cached ImageAttachmentRef (1 download total!)
    mode = 'handoff'
    downloadResourceBuffer.mockClear()
    await manager.inbound.handleInbound('bot-mm', transport, makeMsg({ messageId: 'om_err_1', imageKeys: ['img_err'] }))

    expect(downloadResourceBuffer).toHaveBeenCalledTimes(1)
    expect(runtime.savedAttachments).toHaveLength(2)
    expect(runtime.savedAttachments[1]).toMatchObject({ mediaType: 'image/jpeg', name: 'img_err.jpg' })
    expect(runtime.workerContentBlocks).toHaveLength(1)
    expect(runtime.workerContentBlocks[0]!.filter((b) => b.type === 'image')).toEqual([
      expect.objectContaining({
        type: 'image',
        attachment: expect.objectContaining({ attachmentId: 'sha256:att_2', mediaType: 'image/jpeg' }),
      }),
    ])
    expect(sendReply).toHaveBeenCalledTimes(1)

    await manager.stop()
    store.close()
  })

  it('auto-bypasses image messages when the triage model is text-only without downloading images during triage', async () => {
    const dir = makeTempDir()
    const store = new LarkBridgeStore(dir)
    const runtime = createMultimodalMockCtx({
      inputModalities: ['text'],
      triageDecision: () => ({ action: 'silent', reason: 'should not be called' }),
    })
    const manager = new LarkBridgeManager(
      runtime.ctx,
      {
        dataDir: dir,
        publicBaseUrl: 'http://127.0.0.1:3880',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 200,
        autoInstallCliAndSkill: false,
      },
      store,
    )

    store.upsertBot({
      id: 'bot-mm',
      name: 'TextOnlyTriageBot',
      larkAppId: 'cli_mm_1',
      larkAppSecret: 'mock-secret',
      defaultWorkingDir: dir,
      agentPreset: 'standard',
      receivedReactionEmoji: 'NONE',
      router: {
        enabled: true,
        provider: 'mock-native',
        model: 'mock-vision',
        scope: 'passive_only',
        maxTriageImages: 5,
      },
    })
    store.upsertGroup({
      botId: 'bot-mm',
      chatId: 'oc_mm_chat',
      enabled: true,
      listener: {
        enabled: true,
        name: '监听',
        prompt: '必要时回复',
        msgTypes: ['text', 'post', 'interactive', 'image'],
      },
    })

    const downloadResourceBuffer = vi.fn().mockResolvedValue(PNG_BYTES)
    const sendReply = vi.fn().mockResolvedValue({ messageId: 'om_reply_2' })
    const transport = {
      state: { botOpenId: 'ou_bot_mm', connected: true },
      addReaction: vi.fn().mockResolvedValue(undefined),
      removeReaction: vi.fn().mockResolvedValue(undefined),
      sendReply,
      downloadResourceBuffer,
    } as unknown as LarkBotTransport

    await manager.inbound.handleInbound('bot-mm', transport, makeMsg({ messageId: 'om_img_textonly', imageKeys: ['img_only'] }))

    // Text-only triage model must NOT be called; main runtime receives the image with 1 download
    expect(runtime.llmRequests).toHaveLength(0)
    expect(downloadResourceBuffer).toHaveBeenCalledTimes(1)
    expect(runtime.workerContentBlocks).toHaveLength(1)
    expect(runtime.workerContentBlocks[0]!.filter((b) => b.type === 'image')).toHaveLength(1)
    expect(sendReply).toHaveBeenCalledTimes(1)

    await manager.stop()
    store.close()
  })

  it('auto-prefetches quoted text and quoted images for both triage and main runtime while skipping Feishu card fallback placeholders', async () => {
    const dir = makeTempDir()
    const store = new LarkBridgeStore(dir)
    const runtime = createMultimodalMockCtx({
      inputModalities: ['text', 'image'],
      triageDecision: () => ({ action: 'handoff', reason: '引用报错图文需主运行时排查' }),
    })
    const manager = new LarkBridgeManager(
      runtime.ctx,
      {
        dataDir: dir,
        publicBaseUrl: 'http://127.0.0.1:3880',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 200,
        autoInstallCliAndSkill: false,
      },
      store,
    )

    store.upsertBot({
      id: 'bot-mm',
      name: 'QuoteBot',
      larkAppId: 'cli_mm_1',
      larkAppSecret: 'mock-secret',
      defaultWorkingDir: dir,
      agentPreset: 'standard',
      receivedReactionEmoji: 'NONE',
      router: {
        enabled: true,
        provider: 'mock-native',
        model: 'mock-vision',
        scope: 'all_group',
        maxTriageImages: 5,
      },
    })
    store.upsertGroup({
      botId: 'bot-mm',
      chatId: 'oc_mm_chat',
      enabled: true,
    })

    const getMessageDetail = vi.fn(async (id: string) => {
      if (id === 'om_quoted_post') {
        return {
          messageId: 'om_quoted_post',
          msgType: 'post',
          senderName: 'Alex',
          senderType: 'user' as const,
          text: '网关返回 502 错误',
          createTimeMs: Date.now() - 5000,
          resources: [{ type: 'image' as const, key: 'img_quoted_1' }],
        }
      }
      if (id === 'om_quoted_card_fallback') {
        return {
          messageId: 'om_quoted_card_fallback',
          msgType: 'interactive',
          senderType: 'bot' as const,
          text: '请升级至最新版本客户端，以查看内容',
          createTimeMs: Date.now() - 5000,
          resources: [{ type: 'image' as const, key: 'img_placeholder_icon' }],
        }
      }
      return undefined
    })
    const downloadResourceBuffer = vi.fn().mockResolvedValue(PNG_BYTES)
    const sendReply = vi.fn().mockResolvedValue({ messageId: 'om_reply_q' })
    const transport = {
      state: { botOpenId: 'ou_bot_mm', connected: true },
      addReaction: vi.fn().mockResolvedValue(undefined),
      removeReaction: vi.fn().mockResolvedValue(undefined),
      sendReply,
      getMessageDetail,
      downloadResourceBuffer,
    } as unknown as LarkBotTransport

    // 1. Quoting a post with text + image prefetches both for triage and main runtime (single download!)
    await manager.inbound.handleInbound(
      'bot-mm',
      transport,
      makeMsg({
        messageId: 'om_reply_to_post',
        parentId: 'om_quoted_post',
        msgType: 'text',
        text: '@_user_1 帮我看下这个报错',
        mentions: [{ key: '@_user_1', openId: 'ou_bot_mm', name: 'QuoteBot' }],
        imageKeys: [],
      }),
    )

    expect(getMessageDetail).toHaveBeenCalledWith('om_quoted_post', {
      downloadResources: false,
      includeRaw: false,
      forQuote: true,
    })
    expect(downloadResourceBuffer).toHaveBeenCalledTimes(1)
    expect(downloadResourceBuffer).toHaveBeenCalledWith('om_quoted_post', 'img_quoted_1', 'image')

    // Triage received both quoted text and quoted image block
    const triageContent = runtime.llmRequests[0]!.messages[0]!.content
    const triageText = (triageContent[0] as { text: string }).text
    expect(triageText).toContain('<quoted_message message_id="om_quoted_post"')
    expect(triageText).toContain('网关返回 502 错误')
    expect(triageContent.filter((b) => b.type === 'image')).toHaveLength(1)

    // Main runtime received prefetched quoted text & reused cached image block
    const workerContent = runtime.workerContentBlocks[0]!
    const workerText = (workerContent[0] as { text: string }).text
    expect(workerText).toContain('<quoted_message message_id="om_quoted_post"')
    expect(workerText).toContain('网关返回 502 错误')
    expect(workerText).toContain('已自动附带 1 张引用图片')
    expect(workerContent.filter((b) => b.type === 'image')).toHaveLength(1)

    // 2. Quoting a Feishu Schema 2.0 card fallback must NOT download its placeholder icon
    downloadResourceBuffer.mockClear()
    await manager.inbound.handleInbound(
      'bot-mm',
      transport,
      makeMsg({
        messageId: 'om_reply_to_card',
        parentId: 'om_quoted_card_fallback',
        msgType: 'text',
        text: '@_user_1 接着讲下这点',
        mentions: [{ key: '@_user_1', openId: 'ou_bot_mm', name: 'QuoteBot' }],
        imageKeys: [],
      }),
    )
    expect(downloadResourceBuffer).not.toHaveBeenCalled()
    const workerText2 = (runtime.workerContentBlocks[1]![0] as { text: string }).text
    expect(workerText2).not.toContain('请升级至最新版本客户端')
    expect(workerText2).toContain('引用消息：om_quoted_card_fallback')

    await manager.stop()
    store.close()
  })

  it('deduplicates quoted text, quoted images, and bot replies across follow-up turns in the same thread session', async () => {
    const dir = makeTempDir()
    const store = new LarkBridgeStore(dir)
    const listeners = new Set<(session: Session, event: SessionEvent) => void>()
    const liveAgents = new Map<string, { session: Session; cancel: ReturnType<typeof vi.fn>; followup: (msg: { id?: string; content: readonly ContentBlock[] }) => void }>()
    const workerContentBlocks: Array<readonly ContentBlock[]> = []
    let turnSeq = 0
    let attSeq = 0

    const emit = (session: Session, event: SessionEvent) => {
      for (const fn of [...listeners]) fn(session, event)
    }

    const ctx = {
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      get: (key: string) => {
        if (key === 'workspaceRegistry') {
          return {
            list: () => [],
            create: async (_cwd: string, title?: string) => ({
              id: 'ws-dedup',
              title: title ?? 'demo',
              cwd: '/tmp',
              sessionIds: [],
              attachSession: vi.fn().mockResolvedValue(undefined),
              setTitle: vi.fn().mockResolvedValue(undefined),
            }),
            archivedSessionIds: [],
            archiveSession: async () => true,
          }
        }
        if (key === 'attachments') {
          return {
            saveImage: vi.fn(async (input: { data: Uint8Array; mediaType: string; name?: string }) => ({
              attachmentId: `sha256:dedup_${++attSeq}`,
              mediaType: input.mediaType,
              bytes: input.data.byteLength,
              width: 640,
              height: 480,
              ...(input.name ? { name: input.name } : {}),
            })),
          }
        }
        return undefined
      },
      inject: vi.fn(),
      effect: () => () => {},
      on: (name: string, fn: (session: Session, event: SessionEvent) => void) => {
        if (name === 'session/event') listeners.add(fn)
        return () => {
          listeners.delete(fn)
        }
      },
      llm: {
        listProviders: () => [{ id: 'mock-native', name: 'Mock Native' }],
        listModels: async () => [{ id: 'mock-vision', name: 'Mock Vision' }],
      },
      sessions: { get: () => undefined },
      agents: {
        listPresets: () => [{ id: 'standard', name: 'Standard', defaultModel: 'mock-vision' }],
        get: (sessionId: string) => liveAgents.get(sessionId),
        create: async (opts: { sessionId: string; meta: { cwd: string; agentPreset: string } }) => {
          const recorded: SessionEvent[] = []
          const session = {
            id: opts.sessionId,
            header: { cwd: opts.meta.cwd, agentPreset: opts.meta.agentPreset },
            snapshotEvents: () => [...recorded],
            append: (type: string, data: unknown) => {
              const ev = { seq: recorded.length, type, data } as unknown as SessionEvent
              recorded.push(ev)
              return ev
            },
          } as unknown as Session
          const agent = {
            session,
            cancel: vi.fn(),
            followup: (userMsg: { id?: string; content: readonly ContentBlock[] }) => {
              const turn = ++turnSeq
              workerContentBlocks.push(userMsg.content)
              const userEv = {
                seq: recorded.length,
                type: 'user/message',
                data: { id: userMsg.id, turn, content: userMsg.content },
              } as unknown as SessionEvent
              recorded.push(userEv)
              queueMicrotask(() => {
                emit(session, { type: 'turn/start', data: { turn } } as unknown as SessionEvent)
                emit(session, userEv)
                emit(session, {
                  type: 'assistant/message',
                  data: {
                    turn,
                    message: { role: 'assistant', content: [{ type: 'text', text: `回复 #${turn}` }] },
                  },
                } as unknown as SessionEvent)
                emit(session, {
                  type: 'turn/end',
                  data: { turn, reason: { kind: 'completed' } },
                } as unknown as SessionEvent)
              })
            },
          }
          liveAgents.set(opts.sessionId, agent)
          return {
            agent,
            dispose: async () => {
              liveAgents.delete(opts.sessionId)
            },
          }
        },
      },
    } as unknown as Context

    const manager = new LarkBridgeManager(
      ctx,
      {
        dataDir: dir,
        publicBaseUrl: 'http://127.0.0.1:3880',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 200,
        autoInstallCliAndSkill: false,
      },
      store,
    )

    store.upsertBot({
      id: 'bot-dedup',
      name: 'DedupBot',
      larkAppId: 'cli_dedup_1',
      larkAppSecret: 'mock-secret',
      defaultWorkingDir: dir,
      agentPreset: 'standard',
      receivedReactionEmoji: 'NONE',
    })
    store.upsertGroup({
      botId: 'bot-dedup',
      chatId: 'oc_dedup_chat',
      enabled: true,
    })

    const getMessageDetail = vi.fn(async (id: string) => {
      if (id === 'om_root_with_img') {
        return {
          messageId: 'om_root_with_img',
          msgType: 'post',
          senderName: 'Alex',
          senderType: 'user' as const,
          text: '原始反馈正文，很长的一段诊断说明',
          createTimeMs: Date.now() - 10_000,
          resources: [{ type: 'image' as const, key: 'img_root_1' }],
        }
      }
      if (id === 'om_ext_root') {
        return {
          messageId: 'om_ext_root',
          msgType: 'post',
          senderName: 'Sam',
          senderType: 'user' as const,
          text: '外部根消息正文内容',
          createTimeMs: Date.now() - 10_000,
          resources: [{ type: 'image' as const, key: 'img_ext_1' }],
        }
      }
      if (id === 'om_bot_reply_1') {
        return {
          messageId: 'om_bot_reply_1',
          msgType: 'interactive',
          senderName: 'DedupBot',
          senderType: 'bot' as const,
          text: '回复 #1',
          createTimeMs: Date.now() - 5_000,
          resources: [],
        }
      }
      return undefined
    })
    const downloadResourceBuffer = vi.fn().mockResolvedValue(PNG_BYTES)
    let replySeq = 0
    const sendReply = vi.fn(async (params: { replyToMessageId?: string }) => ({
      messageId: `om_bot_reply_${++replySeq}`,
      rootId:
        params.replyToMessageId === 'om_root_with_img'
          ? 'om_root_with_img'
          : params.replyToMessageId === 'om_ext_reply_1'
            ? 'om_ext_root'
            : undefined,
      threadId:
        params.replyToMessageId === 'om_ext_reply_1' ? 'omt_ext_1' : undefined,
    }))
    const transport = {
      state: { botOpenId: 'ou_bot_dedup', connected: true },
      addReaction: vi.fn().mockResolvedValue(undefined),
      removeReaction: vi.fn().mockResolvedValue(undefined),
      sendReply,
      getMessageDetail,
      downloadResourceBuffer,
    } as unknown as LarkBotTransport

    // 1. Thread root turn with text + image
    await manager.inbound.handleInbound(
      'bot-dedup',
      transport,
      makeMsg({
        botId: 'bot-dedup',
        larkAppId: 'cli_dedup_1',
        botOpenId: 'ou_bot_dedup',
        chatId: 'oc_dedup_chat',
        messageId: 'om_root_with_img',
        msgType: 'post',
        text: '@_user_1 原始反馈正文，很长的一段诊断说明',
        mentions: [{ key: '@_user_1', openId: 'ou_bot_dedup', name: 'DedupBot' }],
        imageKeys: ['img_root_1'],
      }),
    )
    expect(downloadResourceBuffer).toHaveBeenCalledTimes(1)
    expect(workerContentBlocks[0]!.filter((b) => b.type === 'image')).toHaveLength(1)

    // 2. Follow-up reply in the same thread (`parentId === rootId === om_root_with_img`):
    //    must skip getMessageDetail, skip image re-download, and omit <quoted_message>
    await manager.inbound.handleInbound(
      'bot-dedup',
      transport,
      makeMsg({
        botId: 'bot-dedup',
        larkAppId: 'cli_dedup_1',
        botOpenId: 'ou_bot_dedup',
        chatId: 'oc_dedup_chat',
        messageId: 'om_thread_followup_2',
        rootId: 'om_root_with_img',
        parentId: 'om_root_with_img',
        msgType: 'text',
        text: '三个依次交付',
        mentions: [],
        imageKeys: [],
      }),
    )
    expect(getMessageDetail).not.toHaveBeenCalled()
    expect(downloadResourceBuffer).toHaveBeenCalledTimes(1)
    expect(workerContentBlocks[1]!.filter((b) => b.type === 'image')).toHaveLength(0)
    const turn2Text = (workerContentBlocks[1]![0] as { text: string }).text
    expect(turn2Text).toContain('thread_id="om_root_with_img"')
    expect(turn2Text).toContain('quoted_message_id="om_root_with_img"')
    expect(turn2Text).not.toContain('<quoted_message')
    expect(turn2Text).not.toContain('原始反馈正文')

    // 3. Explicit quote of the bot's own reply (`om_bot_reply_1`) in the same thread:
    //    must skip getMessageDetail & <quoted_message> body, leaving only a concise pointer
    await manager.inbound.handleInbound(
      'bot-dedup',
      transport,
      makeMsg({
        botId: 'bot-dedup',
        larkAppId: 'cli_dedup_1',
        botOpenId: 'ou_bot_dedup',
        chatId: 'oc_dedup_chat',
        messageId: 'om_thread_followup_3',
        rootId: 'om_root_with_img',
        parentId: 'om_bot_reply_1',
        msgType: 'text',
        text: '按你上面说的直接做',
        mentions: [],
        imageKeys: [],
      }),
    )
    expect(getMessageDetail).not.toHaveBeenCalled()
    const turn3Text = (workerContentBlocks[2]![0] as { text: string }).text
    expect(turn3Text).not.toContain('<quoted_message')
    expect(turn3Text).toContain('引用消息：om_bot_reply_1（内容已在本会话前文中')

    // 4. New thread starting from an unseen external root (`om_ext_root` with image):
    //    first turn expands text + image; second turn in same thread must NOT repeat either
    await manager.inbound.handleInbound(
      'bot-dedup',
      transport,
      makeMsg({
        botId: 'bot-dedup',
        larkAppId: 'cli_dedup_1',
        botOpenId: 'ou_bot_dedup',
        chatId: 'oc_dedup_chat',
        messageId: 'om_ext_reply_1',
        rootId: 'om_ext_root',
        parentId: 'om_ext_root',
        msgType: 'text',
        text: '@_user_1 帮我分析下',
        mentions: [{ key: '@_user_1', openId: 'ou_bot_dedup', name: 'DedupBot' }],
        imageKeys: [],
      }),
    )
    expect(getMessageDetail).toHaveBeenCalledTimes(1)
    expect(downloadResourceBuffer).toHaveBeenCalledTimes(2)
    expect(workerContentBlocks[3]!.filter((b) => b.type === 'image')).toHaveLength(1)
    expect((workerContentBlocks[3]![0] as { text: string }).text).toContain('<quoted_message message_id="om_ext_root"')

    await manager.inbound.handleInbound(
      'bot-dedup',
      transport,
      makeMsg({
        botId: 'bot-dedup',
        larkAppId: 'cli_dedup_1',
        botOpenId: 'ou_bot_dedup',
        chatId: 'oc_dedup_chat',
        messageId: 'om_ext_reply_2',
        threadId: 'omt_ext_1',
        rootId: 'om_ext_root',
        parentId: 'om_ext_root',
        msgType: 'text',
        text: '继续改代码',
        mentions: [],
        imageKeys: [],
      }),
    )
    expect(getMessageDetail).toHaveBeenCalledTimes(1)
    expect(downloadResourceBuffer).toHaveBeenCalledTimes(2)
    expect(workerContentBlocks[4]!.filter((b) => b.type === 'image')).toHaveLength(0)
    const extTurn2Text = (workerContentBlocks[4]![0] as { text: string }).text
    expect(extTurn2Text).not.toContain('<quoted_message')
    expect(extTurn2Text).not.toContain('外部根消息正文内容')

    await manager.stop()
    store.close()
  })

  it('carries over a recent same-sender image (outside debounce, without quote) to both triage and main runtime with single download', async () => {
    const dir = makeTempDir()
    const store = new LarkBridgeStore(dir)
    const triageDecisions: Array<Record<string, unknown>> = [
      { action: 'silent', reason: '纯分享结论截图，无求助诉求' },
      { action: 'handoff', reason: '追问前文截图术语，交主运行时结合图片解释' },
    ]
    const runtime = createMultimodalMockCtx({
      inputModalities: ['text', 'image'],
      triageDecision: () => triageDecisions.shift() ?? { action: 'silent', reason: 'default' },
    })
    const manager = new LarkBridgeManager(
      runtime.ctx,
      {
        dataDir: dir,
        publicBaseUrl: 'http://127.0.0.1:3880',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 200,
        autoInstallCliAndSkill: false,
      },
      store,
    )

    store.upsertBot({
      id: 'bot-mm',
      name: 'VisionBot',
      larkAppId: 'cli_mm_1',
      larkAppSecret: 'mock-secret',
      defaultWorkingDir: dir,
      agentPreset: 'standard',
      receivedReactionEmoji: 'NONE',
      router: {
        enabled: true,
        provider: 'mock-native',
        model: 'mock-vision',
        scope: 'all_group',
        maxTriageImages: 5,
      },
    })
    store.upsertGroup({
      botId: 'bot-mm',
      chatId: 'oc_mm_chat',
      chatName: '技术交流群',
      enabled: true,
      listener: {
        enabled: true,
        name: '工作日常',
        prompt: '遇到技术疑问时结合上下文简明解释',
        msgTypes: ['text', 'post', 'interactive', 'image'],
        debounceSeconds: 0,
      },
    })

    const downloadResourceBuffer = vi.fn().mockResolvedValue(JPEG_BYTES)
    const sendReply = vi.fn().mockResolvedValue({ messageId: 'om_reply_ctx_1' })
    const transport = {
      state: { botOpenId: 'ou_bot_mm', connected: true },
      addReaction: vi.fn().mockResolvedValue(undefined),
      removeReaction: vi.fn().mockResolvedValue(undefined),
      sendReply,
      downloadResourceBuffer,
      resolveUserSummary: vi.fn().mockResolvedValue({ name: 'Alex' }),
    } as unknown as LarkBotTransport

    // 1. User posts a standalone screenshot -> triage sees it and decides silent
    await manager.inbound.handleInbound(
      'bot-mm',
      transport,
      makeMsg({
        messageId: 'om_screenshot_1',
        msgType: 'image',
        senderOpenId: 'ou_alex',
        text: '',
        imageKeys: ['img_screenshot_1'],
      }),
    )
    expect(runtime.llmRequests).toHaveLength(1)
    expect(runtime.workerContentBlocks).toHaveLength(0)

    // 2. Same user posts a standalone text follow-up without quoting the image ->
    //    triage automatically receives the recent image + annotation, hands off, and
    //    main runtime reuses the cached attachment (1 download for this turn!)
    downloadResourceBuffer.mockClear()
    await manager.inbound.handleInbound(
      'bot-mm',
      transport,
      makeMsg({
        messageId: 'om_followup_text_1',
        msgType: 'text',
        senderOpenId: 'ou_alex',
        text: '啥叫负载放大？',
        rawContent: '{"text":"啥叫负载放大？"}',
        imageKeys: [],
      }),
    )

    expect(runtime.llmRequests).toHaveLength(2)
    const secondTriageBlocks = runtime.llmRequests[1]!.messages[0]!.content
    const secondTriageText = (secondTriageBlocks[0] as { text: string }).text
    expect(secondTriageText).toContain('images=1')
    expect(secondTriageText).toContain('[Alex] [image]（已附带 1 张图片）')
    expect(secondTriageBlocks.filter((b) => b.type === 'image')).toHaveLength(1)

    // Shared InboundMediaCache ensures the carried-over image is downloaded only once for turn 2
    expect(downloadResourceBuffer).toHaveBeenCalledTimes(1)
    expect(downloadResourceBuffer).toHaveBeenCalledWith('om_screenshot_1', 'img_screenshot_1', 'image')
    expect(runtime.workerContentBlocks).toHaveLength(1)
    const workerBlocks = runtime.workerContentBlocks[0]!
    expect(workerBlocks.filter((b) => b.type === 'image')).toHaveLength(1)
    const workerText = (workerBlocks[0] as { text: string }).text
    expect(workerText).toContain('<recent_context_images>')
    expect(workerText).toContain('message_id="om_screenshot_1"')
    expect(sendReply).toHaveBeenCalledTimes(1)

    await manager.stop()
    store.close()
  })

  it('degrades gracefully without triggering image bypass or fail-open when triage model is text-only or context image download fails', async () => {
    const dir = makeTempDir()
    const store = new LarkBridgeStore(dir)
    const runtime = createMultimodalMockCtx({
      inputModalities: ['text'],
      triageDecision: () => ({ action: 'silent', reason: '无把握旁听静默' }),
    })
    const manager = new LarkBridgeManager(
      runtime.ctx,
      {
        dataDir: dir,
        publicBaseUrl: 'http://127.0.0.1:3880',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 200,
        autoInstallCliAndSkill: false,
      },
      store,
    )

    store.upsertBot({
      id: 'bot-mm',
      name: 'TextOnlyTriageBot',
      larkAppId: 'cli_mm_1',
      larkAppSecret: 'mock-secret',
      defaultWorkingDir: dir,
      agentPreset: 'standard',
      receivedReactionEmoji: 'NONE',
      router: {
        enabled: true,
        provider: 'mock-native',
        model: 'mock-text',
        scope: 'all_group',
        bypass: { senderTypes: [], msgTypes: ['image'], keywords: [] },
        maxTriageImages: 5,
      },
    })
    store.upsertGroup({
      botId: 'bot-mm',
      chatId: 'oc_mm_chat',
      enabled: true,
      listener: {
        enabled: true,
        name: '监听纯文本',
        prompt: '必要时介入',
        msgTypes: ['text'],
        debounceSeconds: 0,
      },
    })

    const downloadResourceBuffer = vi.fn().mockResolvedValue(undefined)
    const transport = {
      state: { botOpenId: 'ou_bot_mm', connected: true },
      addReaction: vi.fn().mockResolvedValue(undefined),
      removeReaction: vi.fn().mockResolvedValue(undefined),
      sendReply: vi.fn().mockResolvedValue({ messageId: 'om_reply_textonly' }),
      downloadResourceBuffer,
      getCachedUserName: () => 'Sam',
    } as unknown as LarkBotTransport

    // 1. Image message ignored by text-only listener is still recorded in group context with imageKeys
    await manager.inbound.handleInbound(
      'bot-mm',
      transport,
      makeMsg({
        messageId: 'om_ignored_img_1',
        msgType: 'image',
        senderOpenId: 'ou_sam',
        text: '',
        imageKeys: ['img_ignored_1'],
      }),
    )

    // 2. Follow-up text must STILL enter text-only triage (NOT image-bypassed / NOT fail-open),
    //    and <recent_context> marks the prior image as unattached so triage follows anti-awkward rules
    await manager.inbound.handleInbound(
      'bot-mm',
      transport,
      makeMsg({
        messageId: 'om_text_after_img',
        msgType: 'text',
        senderOpenId: 'ou_sam',
        text: '啥意思呀',
        rawContent: '{"text":"啥意思呀"}',
        imageKeys: [],
      }),
    )

    expect(runtime.llmRequests).toHaveLength(1)
    expect(downloadResourceBuffer).not.toHaveBeenCalled()
    expect(runtime.workerContentBlocks).toHaveLength(0)
    const triageText = (runtime.llmRequests[0]!.messages[0]!.content[0] as { text: string }).text
    expect(triageText).toContain('[Sam] [图片消息]（图片未附带）')

    await manager.stop()
    store.close()
  })

  it('carries over a recent ignored group image on explicit @mention (passive_only) and deduplicates it on follow-up thread turns', async () => {
    const dir = makeTempDir()
    const store = new LarkBridgeStore(dir)
    const listeners = new Set<(session: Session, event: SessionEvent) => void>()
    const recordedEvents: SessionEvent[] = []
    const workerContentBlocks: Array<readonly ContentBlock[]> = []
    let turnSeq = 0
    const emit = (session: Session, event: SessionEvent) => {
      for (const fn of [...listeners]) fn(session, event)
    }

    let liveAgent: { session: Session } | undefined
    const ctx = {
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      get: (key: string) => {
        if (key === 'workspaceRegistry') {
          return {
            list: () => [],
            create: async (_cwd: string, title?: string) => ({
              id: 'ws-ctx',
              title: title ?? 'demo',
              cwd: dir,
              sessionIds: [],
              attachSession: vi.fn().mockResolvedValue(undefined),
              setTitle: vi.fn().mockResolvedValue(undefined),
            }),
            archivedSessionIds: [],
            archiveSession: async () => true,
          }
        }
        return undefined
      },
      inject: vi.fn(),
      effect: () => () => {},
      on: (name: string, fn: (session: Session, event: SessionEvent) => void) => {
        if (name === 'session/event') listeners.add(fn)
        return () => listeners.delete(fn)
      },
      llm: {
        listProviders: () => [{ id: 'mock-native', name: 'Mock Native' }],
        listModels: async () => [{ id: 'mock-vision', name: 'Mock Vision' }],
        stream: vi.fn(),
      },
      sessions: { get: () => undefined },
      agents: {
        listPresets: () => [{ id: 'standard', name: 'Standard', defaultModel: 'mock-vision' }],
        get: (sid: string) => (liveAgent?.session.id === sid ? liveAgent : undefined),
        create: async (opts: { sessionId: string; meta: { cwd: string; agentPreset: string } }) => {
          const session = {
            id: opts.sessionId,
            header: { cwd: opts.meta.cwd, agentPreset: opts.meta.agentPreset },
            snapshotEvents: () => [...recordedEvents],
            append: (type: string, data: unknown) => {
              const ev = { seq: recordedEvents.length, type, data } as unknown as SessionEvent
              recordedEvents.push(ev)
              return ev
            },
          } as unknown as Session
          const agent = {
            session,
            cancel: vi.fn(),
            followup: (userMsg: { id?: string; content: readonly ContentBlock[] }) => {
              const turn = ++turnSeq
              workerContentBlocks.push(userMsg.content)
              const userEv = {
                seq: recordedEvents.length,
                type: 'user/message',
                data: { id: userMsg.id, turn, content: userMsg.content },
              } as unknown as SessionEvent
              recordedEvents.push(userEv)
              queueMicrotask(() => {
                emit(session, { type: 'turn/start', data: { turn } } as unknown as SessionEvent)
                emit(session, userEv)
                emit(session, {
                  type: 'assistant/message',
                  data: {
                    turn,
                    message: { role: 'assistant', content: [{ type: 'text', text: `回复 #${turn}` }] },
                  },
                } as unknown as SessionEvent)
                emit(session, {
                  type: 'turn/end',
                  data: { turn, reason: { kind: 'completed' } },
                } as unknown as SessionEvent)
              })
            },
          }
          liveAgent = agent
          return { agent, dispose: async () => {} }
        },
      },
    } as unknown as Context

    const manager = new LarkBridgeManager(
      ctx,
      {
        dataDir: dir,
        publicBaseUrl: 'http://127.0.0.1:3880',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 200,
        autoInstallCliAndSkill: false,
      },
      store,
    )

    store.upsertBot({
      id: 'bot-mention-ctx',
      name: 'HelperBot',
      larkAppId: 'cli_mctx_1',
      larkAppSecret: 'mock-secret',
      defaultWorkingDir: dir,
      agentPreset: 'standard',
      receivedReactionEmoji: 'NONE',
      router: {
        enabled: true,
        provider: 'mock-native',
        model: 'mock-vision',
        scope: 'passive_only',
      },
    })
    store.upsertGroup({
      botId: 'bot-mention-ctx',
      chatId: 'oc_mctx_chat',
      enabled: true,
    })

    const downloadResourceBuffer = vi.fn().mockResolvedValue(PNG_BYTES)
    const sendReply = vi.fn().mockResolvedValue({
      messageId: 'om_bot_mctx_1',
      rootId: 'om_mention_1',
      threadId: 'omt_mctx_1',
    })
    const transport = {
      state: { botOpenId: 'ou_bot_mctx', connected: true },
      addReaction: vi.fn().mockResolvedValue(undefined),
      removeReaction: vi.fn().mockResolvedValue(undefined),
      sendReply,
      downloadResourceBuffer,
      getCachedUserName: (oid: string) => (oid === 'ou_peer_a' ? 'Alex' : 'Sam'),
      resolveUserSummary: vi.fn(async (oid: string) => ({ name: oid === 'ou_peer_a' ? 'Alex' : 'Sam' })),
    } as unknown as LarkBotTransport

    // 1. Peer Alex posts an image (ignored by trigger rules, recorded into group triage context)
    await manager.inbound.handleInbound(
      'bot-mention-ctx',
      transport,
      makeMsg({
        botId: 'bot-mention-ctx',
        larkAppId: 'cli_mctx_1',
        botOpenId: 'ou_bot_mctx',
        chatId: 'oc_mctx_chat',
        messageId: 'om_peer_img_1',
        msgType: 'image',
        senderOpenId: 'ou_peer_a',
        text: '',
        imageKeys: ['img_peer_1'],
      }),
    )

    // 2. Peer Sam @mentions bot asking about the image (passive_only skips triage -> goes straight to worker)
    await manager.inbound.handleInbound(
      'bot-mention-ctx',
      transport,
      makeMsg({
        botId: 'bot-mention-ctx',
        larkAppId: 'cli_mctx_1',
        botOpenId: 'ou_bot_mctx',
        chatId: 'oc_mctx_chat',
        messageId: 'om_mention_1',
        msgType: 'text',
        senderOpenId: 'ou_peer_b',
        text: '@_user_1 帮看下上面这张图',
        mentions: [{ key: '@_user_1', openId: 'ou_bot_mctx', name: 'HelperBot' }],
        imageKeys: [],
      }),
    )
    expect(downloadResourceBuffer).toHaveBeenCalledTimes(1)
    expect(workerContentBlocks[0]!.filter((b) => b.type === 'image')).toHaveLength(1)
    expect((workerContentBlocks[0]![0] as { text: string }).text).toContain('<recent_context_images>')
    expect((workerContentBlocks[0]![0] as { text: string }).text).toContain('message_id="om_peer_img_1"')

    // 3. Follow-up @mention in the same active thread must NOT re-attach the same context image
    await manager.inbound.handleInbound(
      'bot-mention-ctx',
      transport,
      makeMsg({
        botId: 'bot-mention-ctx',
        larkAppId: 'cli_mctx_1',
        botOpenId: 'ou_bot_mctx',
        chatId: 'oc_mctx_chat',
        messageId: 'om_mention_2',
        rootId: 'om_mention_1',
        threadId: 'omt_mctx_1',
        msgType: 'text',
        senderOpenId: 'ou_peer_b',
        text: '@_user_1 还有别的建议吗',
        mentions: [{ key: '@_user_1', openId: 'ou_bot_mctx', name: 'HelperBot' }],
        imageKeys: [],
      }),
    )
    expect(downloadResourceBuffer).toHaveBeenCalledTimes(1)
    expect(workerContentBlocks[1]!.filter((b) => b.type === 'image')).toHaveLength(0)
    expect((workerContentBlocks[1]![0] as { text: string }).text).not.toContain('<recent_context_images>')

    await manager.stop()
    store.close()
  })

  it('backfills imageKeys from Feishu listMessages on cold start and persists them across SQLite restart', async () => {
    const dir = makeTempDir()
    const store1 = new LarkBridgeStore(dir)
    const runtime1 = createMultimodalMockCtx({
      inputModalities: ['text', 'image'],
      triageDecision: () => ({ action: 'silent', reason: '测试冷启动历史图片回填' }),
    })
    const manager1 = new LarkBridgeManager(
      runtime1.ctx,
      {
        dataDir: dir,
        publicBaseUrl: 'http://127.0.0.1:3880',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 200,
        autoInstallCliAndSkill: false,
      },
      store1,
    )

    store1.upsertBot({
      id: 'bot-mm',
      name: 'ColdStartBot',
      larkAppId: 'cli_mm_1',
      larkAppSecret: 'mock-secret',
      defaultWorkingDir: dir,
      agentPreset: 'standard',
      receivedReactionEmoji: 'NONE',
      router: {
        enabled: true,
        provider: 'mock-native',
        model: 'mock-vision',
        scope: 'all_group',
        maxTriageImages: 5,
      },
    })
    store1.upsertGroup({
      botId: 'bot-mm',
      chatId: 'oc_mm_chat',
      enabled: true,
      listener: {
        enabled: true,
        name: '监听',
        prompt: '必要时回复',
        msgTypes: ['text', 'image'],
        debounceSeconds: 0,
      },
    })

    const downloadResourceBuffer = vi.fn().mockResolvedValue(JPEG_BYTES)
    const listMessages = vi.fn().mockResolvedValue([
      {
        messageId: 'om_cold_img_1',
        msgType: 'image',
        senderOpenId: 'ou_alex',
        senderName: 'Alex',
        senderType: 'user',
        text: '[image]',
        createTimeMs: Date.now() - 15_000,
        resources: [{ type: 'image', key: 'img_cold_1' }],
      },
    ])
    const transport = {
      state: { botOpenId: 'ou_bot_mm', connected: true },
      addReaction: vi.fn().mockResolvedValue(undefined),
      removeReaction: vi.fn().mockResolvedValue(undefined),
      sendReply: vi.fn().mockResolvedValue({ messageId: 'om_reply_cold' }),
      downloadResourceBuffer,
      listMessages,
      resolveUserSummary: vi.fn().mockResolvedValue({ name: 'Alex' }),
    } as unknown as LarkBotTransport

    // Cold start: listMessages backfills om_cold_img_1 with imageKeys -> carried into triage
    await manager1.inbound.handleInbound(
      'bot-mm',
      transport,
      makeMsg({
        messageId: 'om_cold_text_1',
        msgType: 'text',
        senderOpenId: 'ou_alex',
        text: '这张图啥意思',
        imageKeys: [],
      }),
    )
    expect(listMessages).toHaveBeenCalledTimes(1)
    expect(downloadResourceBuffer).toHaveBeenCalledWith('om_cold_img_1', 'img_cold_1', 'image')
    expect(runtime1.llmRequests[0]!.messages[0]!.content.filter((b) => b.type === 'image')).toHaveLength(1)

    await manager1.stop()
    store1.close()

    // Restart with fresh store/manager: persisted SQLite history retains imageKeys without calling listMessages
    const store2 = new LarkBridgeStore(dir)
    const runtime2 = createMultimodalMockCtx({
      inputModalities: ['text', 'image'],
      triageDecision: () => ({ action: 'silent', reason: '重启后上下文图片仍在' }),
    })
    const manager2 = new LarkBridgeManager(
      runtime2.ctx,
      {
        dataDir: dir,
        publicBaseUrl: 'http://127.0.0.1:3880',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 200,
        autoInstallCliAndSkill: false,
      },
      store2,
    )
    downloadResourceBuffer.mockClear()
    listMessages.mockClear()
    listMessages.mockResolvedValue([])

    await manager2.inbound.handleInbound(
      'bot-mm',
      transport,
      makeMsg({
        messageId: 'om_after_restart_text_2',
        msgType: 'text',
        senderOpenId: 'ou_alex',
        text: '再解释一下细节',
        imageKeys: [],
      }),
    )
    expect(downloadResourceBuffer).toHaveBeenCalledWith('om_cold_img_1', 'img_cold_1', 'image')
    expect(runtime2.llmRequests[0]!.messages[0]!.content.filter((b) => b.type === 'image')).toHaveLength(1)

    await manager2.stop()
    store2.close()
  })
})

it('checks recall before returning cached quotes and before admitting their media', async () => {
  let recalled = false
  const cache = new InboundMediaCache()
  const transport = {
    isMessageRecalled: () => recalled,
    getMessageDetail: vi.fn(async () => ({
      messageId: 'om_quote', msgType: 'post', text: '正文 https://example.org/workmate-apps#grantMarker',
      resources: [{ type: 'image', key: 'fixture' }],
    })),
    downloadResourceBuffer: vi.fn(async () => JPEG_BYTES),
  } as unknown as LarkBotTransport
  const first = await cache.prefetchQuotedMessage(transport, 'om_quote')
  expect(first?.text).toContain('正文')
  expect(first?.text).not.toContain('grantMarker')
  recalled = true
  expect(await cache.prefetchQuotedMessage(transport, 'om_quote')).toBeUndefined()
  expect(await cache.admitImage({} as Context, transport, 'om_quote', 'fixture')).toBeUndefined()
  expect(transport.getMessageDetail).toHaveBeenCalledTimes(1)
  expect(transport.downloadResourceBuffer).not.toHaveBeenCalled()
})

describe('queued quote recall', () => {
  function fixture(revoke: 'parent' | 'child', options: {
    readonly recallOnKey?: string
    readonly ownKeys?: readonly string[]
    readonly quotedKeys?: readonly string[]
  } = {}) {
    const recalled = new Set<string>()
    const recall = () => recalled.add(revoke)
    const runtime = createMultimodalMockCtx({
      inputModalities: ['text', 'image'],
      triageDecision: () => ({ action: 'handoff', reason: '交给主运行时' }),
    })
    const transport = {
      state: { botOpenId: 'ou_bot_mm', connected: true },
      isMessageRecalled: (id: string) => recalled.has(id),
      hasRecalledMessage: (ids: readonly string[]) => ids.some(id => recalled.has(id)),
      getMessageDetail: async () => ({
        messageId: 'parent', msgType: 'merge_forward', forwardedMessageIds: ['child'],
        text: '已撤回的引用标记',
        resources: (options.quotedKeys ?? ['quotedResource']).map(key => ({ type: 'image', key })),
      }),
      downloadResourceBuffer: vi.fn(async (_id: string, key: string) => {
        if (key === options.recallOnKey) recall()
        return PNG_BYTES
      }),
      addReaction: vi.fn(), removeReaction: vi.fn(),
      sendReply: vi.fn().mockResolvedValue({ messageId: 'reply' }),
    } as unknown as LarkBotTransport
    const msg = makeMsg({
      parentId: 'parent', msgType: 'post', text: '@_user_1 请分析我的截图',
      mentions: [{ key: '@_user_1', openId: 'ou_bot_mm', name: 'QuoteBot' }],
      imageKeys: options.ownKeys ?? ['ownResource'],
    })
    const bot = LarkBotConfigSchema.parse({
      id: msg.botId, name: 'QuoteBot', larkAppId: msg.larkAppId, larkAppSecret: 'mock-secret',
      defaultWorkingDir: makeTempDir(), agentPreset: 'standard', receivedReactionEmoji: 'NONE',
      router: {
        enabled: true, provider: 'mock-native', model: 'mock-vision', scope: 'all_group',
        maxTriageImages: 5,
      },
    })
    return { bot, msg, runtime, transport, recall }
  }

  function expectImageKeys(blocks: readonly ContentBlock[], keys: readonly string[]) {
    expect(blocks.filter(block => block.type === 'image')).toMatchObject(
      keys.map(key => ({ attachment: { name: key + '.png' } })),
    )
  }

  function expectOwnQuestion(blocks: readonly ContentBlock[], keys: readonly string[] = ['ownResource']) {
    expect(JSON.stringify(blocks)).toContain('请分析我的截图')
    expect(JSON.stringify(blocks)).not.toMatch(/已撤回的引用标记|quotedResource|<quoted_message/)
    expectImageKeys(blocks, keys)
  }

  async function queued(input: ReturnType<typeof fixture>) {
    const { bot, msg, transport, runtime } = input
    const mediaCache = new InboundMediaCache()
    const prefetchedQuote = await mediaCache.prefetchQuotedMessage(transport, 'parent')
    expect(prefetchedQuote?.text).toContain('已撤回的引用标记')
    const item = {
      msg, mediaCache, prefetchedQuote,
      decision: { trigger: 'mention', userText: '请分析我的截图', turnReminders: [], workingDir: bot.defaultWorkingDir },
    } as QueuedWorkerTurnItem
    const composeFirstTurnReminder = vi.fn()
    const hydrator = new InboundPayloadHydrator({
      ctx: runtime.ctx, store: {}, memory: { composeFirstTurnReminder },
    } as never)
    return { ...input, item, mediaCache, hydrator, composeFirstTurnReminder }
  }

  it.each([
    ['batch', 'parent', 'queue'],
    ['steer', 'parent', 'queue'],
    ['batch', 'parent', 'download'],
    ['steer', 'child', 'download'],
    ['batch', 'child', 'submit'],
  ] as const)('drops %s quote when %s is recalled during %s', async (mode, revoke, timing) => {
    const { bot, transport, recall, item, mediaCache, hydrator, composeFirstTurnReminder } =
      await queued(fixture(revoke, { recallOnKey: timing === 'download' ? 'ownResource' : undefined }))
    if (timing === 'queue') recall()
    if (timing === 'submit') {
      const render = await hydrator.prepareBatchPrompt(bot, transport, [item], item.decision, true)
      recall()
      expectOwnQuestion(render())
    } else {
      expectOwnQuestion(mode === 'batch'
        ? await hydrator.buildBatchPrompt(bot, transport, [item], item.decision, true)
        : await hydrator.buildMidTurnSteerContent(transport, item))
    }
    if (mode === 'batch') expect(composeFirstTurnReminder).toHaveBeenCalledWith(
      expect.anything(), expect.objectContaining({ queryText: '请分析我的截图' }),
    )
    if (timing === 'queue') expect(transport.downloadResourceBuffer).toHaveBeenCalledTimes(1)
    expect(await mediaCache.prefetchQuotedMessage(transport, 'parent')).toBeUndefined()
  })

  const quotedKeys = (count: number) => Array.from({ length: count }, (_, i) => 'quotedResource' + i)
  const twoOriginals = ['first', 'second']

  for (const mode of ['batch', 'steer'] as const) {
    it.each([
      [8, twoOriginals, 'first'],
      [9, twoOriginals, 'first'],
      [10, ['first'], 'quotedResource8'],
    ] as const)(mode + ' retains originals when a merged quote of %i images is revoked during download', async (n, ownKeys, recallOnKey) => {
      const { bot, transport, item, hydrator } = await queued(fixture('child', {
        ownKeys, quotedKeys: quotedKeys(n), recallOnKey,
      }))
      const blocks = mode === 'batch'
        ? await hydrator.buildBatchPrompt(bot, transport, [item], item.decision, true)
        : await hydrator.buildMidTurnSteerContent(transport, item)
      expectOwnQuestion(blocks, ownKeys)
      expect(transport.downloadResourceBuffer).toHaveBeenCalledTimes(n === 10 ? 10 : ownKeys.length)
    })

    it(mode + ' reserves slots for unique debounced and current images before a full quote', async () => {
      const quotes = quotedKeys(10)
      const { bot, transport, item, hydrator } = await queued(fixture('parent', {
        ownKeys: ['last', 'last'], quotedKeys: [quotes[0]!, ...quotes],
      }))
      const first = { messageId: 'earlier', imageKey: 'first' }
      const merged = { ...item, extraImageTargets: [first, first] }
      const blocks = mode === 'batch'
        ? await hydrator.buildBatchPrompt(bot, transport, [merged], item.decision, true)
        : await hydrator.buildMidTurnSteerContent(transport, merged)
      expectImageKeys(blocks, [...quotes.slice(0, 8), 'first', 'last'])
      expect(transport.downloadResourceBuffer).toHaveBeenCalledTimes(10)
      if (mode === 'batch') {
        expect(blocks[0]).toMatchObject({ text: expect.stringContaining('images="10"') })
        expect(blocks[0]).toMatchObject({ text: expect.stringContaining('已自动附带 8 张引用图片') })
        expect(blocks[0]).toMatchObject({ text: expect.stringContaining('另有 2 张引用图片未附带') })
      }
    })
  }

  it('uses all ten slots for originals before quoting or adding recent context images', async () => {
    const ownKeys = Array.from({ length: 10 }, (_, i) => 'original' + i)
    const { bot, transport, item, hydrator } = await queued(fixture('parent', { ownKeys }))
    const current = {
      ...item,
      recentContextImages: [{ messageId: 'recent', imageKey: 'context', timestampMs: Date.now() }],
    }
    const blocks = await hydrator.buildBatchPrompt(bot, transport, [current], item.decision, true)
    expectImageKeys(blocks, ownKeys)
    expect(transport.downloadResourceBuffer).toHaveBeenCalledTimes(10)
    expect(blocks[0]).toMatchObject({ text: expect.stringContaining('另有 1 张引用图片未附带') })
    expect(JSON.stringify(blocks)).not.toContain('已自动附带')
  })

  it.each([8, 9])('still delivers both originals when a %i-image quote is revoked just before submit', async n => {
    const { bot, transport, item, hydrator, recall } = await queued(fixture('parent', {
      ownKeys: twoOriginals, quotedKeys: quotedKeys(n),
    }))
    const render = await hydrator.prepareBatchPrompt(bot, transport, [item], item.decision, true)
    recall()
    expectOwnQuestion(render(), twoOriginals)
    const retry = await hydrator.buildBatchPrompt(bot, transport, [item], item.decision, true)
    expectOwnQuestion(retry, twoOriginals)
    expect(transport.downloadResourceBuffer).toHaveBeenCalledTimes(10)
  })

  it('counts shared quote attachments once across distinct prefetched copies in a batch', async () => {
    const quotes = quotedKeys(9)
    const { bot, transport, item, hydrator } = await queued(fixture('parent', {
      ownKeys: ['last'], quotedKeys: quotes,
    }))
    const earlier = {
      ...item, msg: { ...item.msg, messageId: 'earlier', imageKeys: ['first'] },
      prefetchedQuote: { ...item.prefetchedQuote! }, mediaCache: new InboundMediaCache(),
    }
    const blocks = await hydrator.buildBatchPrompt(bot, transport, [earlier, item], item.decision, true)
    expectImageKeys(blocks, [...quotes.slice(0, 8), 'first', 'last'])
    expect(blocks[0]).toMatchObject({ text: expect.stringContaining('已自动附带 8 张引用图片') })
    expect(blocks[0]).toMatchObject({ text: expect.stringContaining('另有 1 张引用图片未附带') })
    expect(transport.downloadResourceBuffer).toHaveBeenCalledTimes(10)
  })

  it.each([
    ['parent', 1], ['child', 1], ['parent', 8], ['child', 9],
  ] as const)('preserves the original inbound question on %s recall with %i quote images', async (revoke, count) => {
    const ownKeys = count === 1 ? ['ownResource'] : twoOriginals
    const { bot, msg, transport, runtime } = fixture(revoke, {
      ownKeys, quotedKeys: quotedKeys(count), recallOnKey: ownKeys[0],
    })
    const dataDir = bot.defaultWorkingDir
    const store = new LarkBridgeStore(dataDir)
    const manager = new LarkBridgeManager(runtime.ctx, {
      dataDir, publicBaseUrl: 'http://127.0.0.1:3880', idleSweepIntervalMs: 0,
      maxAuditEvents: 200, autoInstallCliAndSkill: false,
    }, store)
    try {
      store.upsertBot(bot)
      store.upsertGroup({ botId: bot.id, chatId: msg.chatId, enabled: true })
      await manager.inbound.handleInbound(bot.id, transport, msg)
      if (count === 1) {
        expectOwnQuestion(runtime.llmRequests[0]!.messages[0]!.content)
        expectOwnQuestion(runtime.persistedTriageUserContents[0]!)
      } else {
        expect(runtime.llmRequests).toHaveLength(0)
      }
      expectOwnQuestion(runtime.workerContentBlocks[0]!, ownKeys)
      expect(transport.downloadResourceBuffer).toHaveBeenCalledTimes(2)
    } finally {
      await manager.stop()
      store.close()
    }
  })
})
