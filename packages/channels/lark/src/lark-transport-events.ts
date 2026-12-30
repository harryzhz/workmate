import { extname } from 'node:path'
import { parseLarkMessageContent } from './message-parser.js'
import type {
  BotAddedToChatEvent,
  InboundLarkMessage,
  LarkMention,
  LarkMessageReactionEvent,
  LarkResourceRef,
  RecalledLarkMessageEvent,
} from './types.js'

export interface CardActionEvent {
  readonly botId: string
  readonly larkAppId: string
  readonly operatorOpenId?: string
  readonly operatorUnionId?: string
  readonly actionValue: Record<string, unknown>
  readonly formValue?: Record<string, unknown>
  readonly inputValue?: string
  readonly option?: string
  readonly options?: readonly string[]
  readonly tag?: string
  readonly name?: string
  readonly messageId?: string
  readonly chatId?: string
}

export interface CardActionResult {
  readonly toast?: string
  readonly toastType?: 'info' | 'success' | 'warning' | 'error'
  readonly card?: Record<string, unknown>
}

export interface ExternalSelfMessageEvent {
  readonly botId: string
  readonly larkAppId: string
  readonly botOpenId: string
  readonly chatId: string
  readonly messageId: string
  readonly createTimeMs: number
}

export type LarkConnectionLifecycleEvent =
  | { readonly type: 'ready' }
  | { readonly type: 'reconnecting' }
  | { readonly type: 'reconnected' }
  | { readonly type: 'error'; readonly error: string }

export interface LarkEventScope {
  readonly botId: string
  readonly larkAppId: string
  readonly botOpenId?: string
}

export function inferLarkUploadFileType(
  fileName: string,
): 'opus' | 'mp4' | 'pdf' | 'doc' | 'xls' | 'ppt' | 'stream' {
  const ext = extname(fileName).toLowerCase()
  if (ext === '.opus') return 'opus'
  if (ext === '.mp4') return 'mp4'
  if (ext === '.pdf') return 'pdf'
  if (ext === '.doc' || ext === '.docx') return 'doc'
  if (ext === '.xls' || ext === '.xlsx' || ext === '.csv') return 'xls'
  if (ext === '.ppt' || ext === '.pptx') return 'ppt'
  return 'stream'
}

export function extractMessageResources(msgType: string, rawContent: string): LarkResourceRef[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawContent)
  } catch {
    return []
  }
  if (!parsed || typeof parsed !== 'object') return []
  const rec = parsed as Record<string, unknown>
  const out: LarkResourceRef[] = []

  if (msgType === 'image' && typeof rec.image_key === 'string' && rec.image_key) {
    out.push({ type: 'image', key: rec.image_key, name: `${rec.image_key}.png` })
    return out
  }
  if (
    (msgType === 'file' || msgType === 'media' || msgType === 'audio') &&
    typeof rec.file_key === 'string' &&
    rec.file_key
  ) {
    const fileName =
      typeof rec.file_name === 'string' && rec.file_name.trim()
        ? rec.file_name.trim()
        : rec.file_key
    out.push({ type: 'file', key: rec.file_key, name: fileName })
    return out
  }

  const seen = new Set<string>()
  const walk = (node: unknown) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) {
      for (const item of node) walk(item)
      return
    }
    const obj = node as Record<string, unknown>
    for (const k of ['image_key', 'img_key']) {
      const val = obj[k]
      if (typeof val === 'string' && val && !seen.has(val)) {
        seen.add(val)
        out.push({ type: 'image', key: val, name: `${val}.png` })
      }
    }
    for (const v of Object.values(obj)) {
      if (v && typeof v === 'object') walk(v)
    }
  }
  walk(rec)
  return out
}

export function normalizeReactionCreatedEvent(
  raw: unknown,
  scope: LarkEventScope,
): LarkMessageReactionEvent | null {
  const rec = raw as {
    message_id?: string
    reaction_id?: string
    reaction_type?: { emoji_type?: string }
    operator_type?: string
    user_id?: { open_id?: string }
    app_id?: string
    action_time?: string
  }
  const messageId = rec?.message_id?.trim()
  if (!messageId) return null
  const operatorType: 'user' | 'app' | 'unknown' =
    rec.operator_type === 'user'
      ? 'user'
      : rec.operator_type === 'app'
        ? 'app'
        : 'unknown'
  const parsedTime = rec.action_time ? Number(rec.action_time) : Date.now()
  return {
    botId: scope.botId,
    larkAppId: scope.larkAppId,
    messageId,
    ...(rec.reaction_id?.trim() ? { reactionId: rec.reaction_id.trim() } : {}),
    ...(rec.reaction_type?.emoji_type?.trim()
      ? { emojiType: rec.reaction_type.emoji_type.trim() }
      : {}),
    ...(rec.user_id?.open_id?.trim() ? { operatorOpenId: rec.user_id.open_id.trim() } : {}),
    ...(rec.app_id?.trim() ? { operatorAppId: rec.app_id.trim() } : {}),
    operatorType,
    actionTimeMs: Number.isFinite(parsedTime) ? parsedTime : Date.now(),
  }
}

export function normalizeReceiveEvent(
  raw: unknown,
  scope: LarkEventScope,
): InboundLarkMessage | undefined {
  const root = raw as Record<string, unknown>
  const message = (root?.message ?? {}) as Record<string, unknown>
  const sender = (root?.sender ?? {}) as Record<string, unknown>
  const senderId = (sender?.sender_id ?? {}) as Record<string, unknown>

  const messageId = typeof message.message_id === 'string' ? message.message_id : ''
  const chatId = typeof message.chat_id === 'string' ? message.chat_id : ''
  if (!messageId || !chatId) return undefined

  const msgType = typeof message.message_type === 'string' ? message.message_type : 'text'
  const rawContent = typeof message.content === 'string' ? message.content : ''
  const parsedContent = parseLarkMessageContent(msgType, rawContent)

  const rawMentions = Array.isArray(message.mentions) ? message.mentions : []
  const mentions: LarkMention[] = rawMentions.map((m) => {
    const rec = (m ?? {}) as Record<string, unknown>
    const idRec = (rec.id ?? {}) as Record<string, unknown>
    return {
      key: typeof rec.key === 'string' ? rec.key : '',
      ...(typeof idRec.open_id === 'string' ? { openId: idRec.open_id } : {}),
      ...(typeof rec.name === 'string' ? { name: rec.name } : {}),
    }
  })

  const senderTypeRaw = sender.sender_type
  const senderType: 'user' | 'bot' =
    senderTypeRaw === 'app' || senderTypeRaw === 'bot' ? 'bot' : 'user'
  const createTimeRaw = Number(message.create_time)

  return {
    botId: scope.botId,
    larkAppId: scope.larkAppId,
    ...(scope.botOpenId ? { botOpenId: scope.botOpenId } : {}),
    messageId,
    chatId,
    chatType: typeof message.chat_type === 'string' ? message.chat_type : 'group',
    ...(typeof message.root_id === 'string' && message.root_id ? { rootId: message.root_id } : {}),
    ...(typeof message.parent_id === 'string' && message.parent_id
      ? { parentId: message.parent_id }
      : {}),
    ...(typeof message.thread_id === 'string' && message.thread_id
      ? { threadId: message.thread_id }
      : {}),
    msgType,
    ...(typeof senderId.open_id === 'string' && senderId.open_id
      ? { senderOpenId: senderId.open_id }
      : {}),
    ...(typeof senderId.union_id === 'string' && senderId.union_id
      ? { senderUnionId: senderId.union_id }
      : {}),
    senderType,
    ...((senderType === 'user' && senderTypeRaw !== 'user') || typeof message.chat_type !== 'string'
      ? { unverifiedEventContext: true as const }
      : {}),
    text: parsedContent.text,
    rawContent,
    mentions,
    imageKeys: parsedContent.imageKeys,
    ...(Number.isSafeInteger(createTimeRaw) && createTimeRaw > 0
      ? { createTimeMs: createTimeRaw }
      : { createTimeMs: Date.now(), createTimeEstimated: true }),
  }
}

export function normalizeRecalledEvent(
  raw: unknown,
  scope: LarkEventScope,
): RecalledLarkMessageEvent | undefined {
  const root = raw as Record<string, unknown>
  const messageId = typeof root?.message_id === 'string' ? root.message_id.trim() : ''
  const chatId = typeof root?.chat_id === 'string' ? root.chat_id.trim() : ''
  if (!messageId || !chatId) return undefined

  const eventId =
    typeof root.event_id === 'string' && root.event_id.trim() ? root.event_id.trim() : undefined
  const recallType =
    typeof root.recall_type === 'string' && root.recall_type.trim()
      ? root.recall_type.trim()
      : undefined
  const rawRecallTime = Number(root.recall_time)
  const recallTimeMs =
    Number.isFinite(rawRecallTime) && rawRecallTime > 0
      ? rawRecallTime < 1e12
        ? Math.round(rawRecallTime * 1000)
        : Math.round(rawRecallTime)
      : undefined

  return {
    botId: scope.botId,
    larkAppId: scope.larkAppId,
    ...(eventId ? { eventId } : {}),
    messageId,
    chatId,
    ...(recallTimeMs ? { recallTimeMs } : {}),
    ...(recallType ? { recallType } : {}),
  }
}

export function normalizeBotAddedEvent(
  raw: unknown,
  scope: LarkEventScope,
): BotAddedToChatEvent | undefined {
  const root = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const chatId = typeof root.chat_id === 'string' ? root.chat_id.trim() : ''
  if (!chatId) return undefined

  const eventId =
    typeof root.event_id === 'string' && root.event_id.trim() ? root.event_id.trim() : undefined
  const i18n = (root.i18n_names && typeof root.i18n_names === 'object'
    ? root.i18n_names
    : {}) as Record<string, unknown>
  const rawName =
    (typeof root.name === 'string' && root.name.trim()) ||
    (typeof i18n.zh_cn === 'string' && i18n.zh_cn.trim()) ||
    (typeof i18n.en_us === 'string' && i18n.en_us.trim()) ||
    undefined
  const operator = (root.operator_id && typeof root.operator_id === 'object'
    ? root.operator_id
    : {}) as Record<string, unknown>
  const operatorOpenId =
    typeof operator.open_id === 'string' && operator.open_id.trim()
      ? operator.open_id.trim()
      : undefined
  const external = typeof root.external === 'boolean' ? root.external : undefined

  return {
    botId: scope.botId,
    larkAppId: scope.larkAppId,
    ...(eventId ? { eventId } : {}),
    chatId,
    ...(rawName ? { chatName: rawName } : {}),
    ...(operatorOpenId ? { operatorOpenId } : {}),
    ...(external !== undefined ? { external } : {}),
  }
}

export function normalizeCardAction(
  raw: unknown,
  scope: LarkEventScope,
): CardActionEvent | undefined {
  const root = raw as Record<string, unknown>
  const operator = (root?.operator ?? {}) as Record<string, unknown>
  const action = (root?.action ?? {}) as Record<string, unknown>
  const context = (root?.context ?? {}) as Record<string, unknown>
  const rawValue = action?.value
  const hasValueObj = Boolean(rawValue && typeof rawValue === 'object' && !Array.isArray(rawValue))
  const rawFormValue = action?.form_value
  const hasFormObj = Boolean(
    rawFormValue && typeof rawFormValue === 'object' && !Array.isArray(rawFormValue),
  )
  if (!hasValueObj && !hasFormObj) return undefined
  const rawOptions = Array.isArray(action?.options)
    ? action.options.filter((v): v is string => typeof v === 'string')
    : undefined
  return {
    botId: scope.botId,
    larkAppId: scope.larkAppId,
    ...(typeof operator.open_id === 'string' ? { operatorOpenId: operator.open_id } : {}),
    ...(typeof operator.union_id === 'string' && operator.union_id.trim()
      ? { operatorUnionId: operator.union_id.trim() } : {}),
    actionValue: hasValueObj ? (rawValue as Record<string, unknown>) : {},
    ...(hasFormObj ? { formValue: rawFormValue as Record<string, unknown> } : {}),
    ...(typeof action?.input_value === 'string' ? { inputValue: action.input_value } : {}),
    ...(typeof action?.option === 'string' ? { option: action.option } : {}),
    ...(rawOptions && rawOptions.length > 0 ? { options: rawOptions } : {}),
    ...(typeof action?.tag === 'string' ? { tag: action.tag } : {}),
    ...(typeof action?.name === 'string' ? { name: action.name } : {}),
    ...(typeof context.open_message_id === 'string' ? { messageId: context.open_message_id } : {}),
    ...(typeof context.open_chat_id === 'string' && context.open_chat_id.trim()
      ? { chatId: context.open_chat_id.trim() }
      : {}),
  }
}
