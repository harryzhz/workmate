import { redactSecretsAndPii } from './cards.js'

export const CARD_ACTION_TRIGGER_CALLBACK = 'card.action.trigger'
export const DEFAULT_OPEN_PLATFORM_ORIGIN = 'https://open.feishu.cn'

export type LarkCardCallbackReadiness = 'ready' | 'missing' | 'unknown'
export type LarkCardCallbackMode = 'websocket' | 'webhook' | 'none'

export interface LarkCardCallbackStatus {
  readonly status: LarkCardCallbackReadiness
  readonly callbackType?: LarkCardCallbackMode
  readonly subscribedCallbacks?: readonly string[]
  readonly hasCustomWebhookUrl?: boolean
  readonly createSource?: string
  readonly checkedAtMs: number
  readonly autoSyncAttempted?: boolean
  readonly autoSyncError?: string
  readonly consoleUrl: string
}

export interface CardCallbackGuideOptions {
  readonly larkAppId: string
  readonly callbackStatus?: LarkCardCallbackStatus
  readonly consoleOrigin?: string
  readonly hasWorkmateFallback?: boolean
}

const GUIDE_MARKER_PHRASE = '当前应用尚未生效卡片回调'

const ALWAYS_CALLBACK_TAGS = new Set([
  'form',
  'input',
  'select_static',
  'multi_select_static',
  'select_person',
  'multi_select_person',
  'date_picker',
  'picker_time',
  'picker_datetime',
  'overflow',
  'checker',
  'select_img',
])

const MAX_TRAVERSE_DEPTH = 12
const MAX_TRAVERSE_NODES = 600

function normalizeOrigin(origin?: string): string {
  const clean = origin?.trim().replace(/\/+$/, '') ?? ''
  if (/^https:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(clean)) {
    return clean
  }
  return DEFAULT_OPEN_PLATFORM_ORIGIN
}

/**
 * Builds the direct Feishu / Lark Open Platform deep link to an app's
 * Event & Callback -> Callback Configuration tab (`?tab=callback`).
 */
export function buildOpenPlatformCallbackUrl(
  larkAppId: string,
  consoleOrigin?: string,
): string {
  const origin = normalizeOrigin(consoleOrigin)
  const appId = larkAppId.trim()
  if (!appId) return `${origin}/app`
  return `${origin}/app/${encodeURIComponent(appId)}/event?tab=callback`
}

export function createUnknownCardCallbackStatus(
  larkAppId: string,
  consoleOrigin?: string,
  checkedAtMs = Date.now(),
): LarkCardCallbackStatus {
  return {
    status: 'unknown',
    checkedAtMs,
    consoleUrl: buildOpenPlatformCallbackUrl(larkAppId, consoleOrigin),
  }
}

export function createReadyCardCallbackStatus(
  larkAppId: string,
  prev?: LarkCardCallbackStatus,
  consoleOrigin?: string,
  checkedAtMs = Date.now(),
): LarkCardCallbackStatus {
  const existing = prev?.subscribedCallbacks ?? []
  const subscribedCallbacks = existing.includes(CARD_ACTION_TRIGGER_CALLBACK)
    ? [...existing]
    : [...existing, CARD_ACTION_TRIGGER_CALLBACK]
  return {
    status: 'ready',
    callbackType: 'websocket',
    subscribedCallbacks,
    ...(prev?.createSource ? { createSource: prev.createSource } : {}),
    checkedAtMs,
    consoleUrl: consoleOrigin
      ? buildOpenPlatformCallbackUrl(larkAppId, consoleOrigin)
      : prev?.consoleUrl || buildOpenPlatformCallbackUrl(larkAppId),
  }
}

/**
 * Evaluates card callback readiness from `GET /open-apis/application/v6/applications/:app_id`
 * response payload (`callback_info` and `create_source`).
 */
export function evaluateCardCallbackFromAppInfo(input: {
  readonly larkAppId: string
  readonly consoleOrigin?: string
  readonly callbackInfo?: {
    readonly callback_type?: string
    readonly request_url?: string
    readonly subscribed_callbacks?: readonly string[]
  }
  readonly createSource?: string
  readonly checkedAtMs?: number
}): LarkCardCallbackStatus {
  const checkedAtMs = input.checkedAtMs ?? Date.now()
  const consoleUrl = buildOpenPlatformCallbackUrl(input.larkAppId, input.consoleOrigin)
  const createSource = input.createSource?.trim() || undefined
  const rawType = input.callbackInfo?.callback_type?.trim().toLowerCase()
  const requestUrl = input.callbackInfo?.request_url?.trim() ?? ''
  const subscribedCallbacks = Array.isArray(input.callbackInfo?.subscribed_callbacks)
    ? input.callbackInfo.subscribed_callbacks
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((item) => item.trim())
    : []

  const callbackType: LarkCardCallbackMode =
    rawType === 'websocket'
      ? 'websocket'
      : rawType === 'webhook'
        ? requestUrl || subscribedCallbacks.length > 0
          ? 'webhook'
          : 'none'
        : 'none'

  const ready =
    callbackType === 'websocket' &&
    subscribedCallbacks.includes(CARD_ACTION_TRIGGER_CALLBACK)

  return {
    status: ready ? 'ready' : 'missing',
    callbackType,
    subscribedCallbacks,
    ...(callbackType === 'webhook' && requestUrl ? { hasCustomWebhookUrl: true } : {}),
    ...(createSource ? { createSource } : {}),
    checkedAtMs,
    consoleUrl,
  }
}

/**
 * Evaluates card callback readiness from Open Platform developer console
 * `POST /developers/v1/callback/:appId` payload.
 */
export function evaluateCardCallbackFromConsole(input: {
  readonly larkAppId: string
  readonly consoleOrigin?: string
  readonly callbackMode?: number
  readonly callbacks?: readonly string[]
  readonly verificationUrl?: string
  readonly checkedAtMs?: number
}): LarkCardCallbackStatus {
  const checkedAtMs = input.checkedAtMs ?? Date.now()
  const consoleUrl = buildOpenPlatformCallbackUrl(input.larkAppId, input.consoleOrigin)
  const subscribedCallbacks = (input.callbacks ?? [])
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .map((item) => item.trim())
  const verificationUrl = input.verificationUrl?.trim() ?? ''

  const callbackType: LarkCardCallbackMode =
    input.callbackMode === 4
      ? 'websocket'
      : input.callbackMode === 1 && (Boolean(verificationUrl) || subscribedCallbacks.length > 0)
        ? 'webhook'
        : 'none'

  const ready =
    callbackType === 'websocket' &&
    subscribedCallbacks.includes(CARD_ACTION_TRIGGER_CALLBACK)

  return {
    status: ready ? 'ready' : 'missing',
    callbackType,
    subscribedCallbacks,
    ...(callbackType === 'webhook' && verificationUrl ? { hasCustomWebhookUrl: true } : {}),
    checkedAtMs,
    consoleUrl,
  }
}

function isCallbackTriggeringButton(node: Record<string, unknown>): boolean {
  if (node.form_action_type === 'submit') return true
  if (Array.isArray(node.behaviors)) {
    for (const behavior of node.behaviors) {
      if (
        behavior &&
        typeof behavior === 'object' &&
        (behavior as { type?: unknown }).type === 'callback'
      ) {
        return true
      }
    }
  }
  if (node.value !== undefined && node.value !== null) {
    return true
  }
  return false
}

/**
 * Returns true if a Feishu interactive card (Schema 2.0 or Schema 1.0) contains
 * any interactive component that dispatches `card.action.trigger` callbacks.
 * Pure display cards and pure URL-link buttons return false.
 */
export function hasInteractiveCallbackElements(card: Record<string, unknown>): boolean {
  const body =
    card.body && typeof card.body === 'object' && !Array.isArray(card.body)
      ? (card.body as Record<string, unknown>)
      : undefined
  const roots: unknown[] = []
  if (Array.isArray(body?.elements)) roots.push(...body.elements)
  if (Array.isArray(card.elements)) roots.push(...card.elements)
  if (roots.length === 0) return false

  let visited = 0
  const stack: Array<{ readonly node: unknown; readonly depth: number }> = roots.map((node) => ({
    node,
    depth: 0,
  }))

  while (stack.length > 0 && visited < MAX_TRAVERSE_NODES) {
    const current = stack.pop()!
    visited += 1
    if (current.depth > MAX_TRAVERSE_DEPTH) continue
    const raw = current.node
    if (Array.isArray(raw)) {
      for (const item of raw) {
        stack.push({ node: item, depth: current.depth + 1 })
      }
      continue
    }
    if (!raw || typeof raw !== 'object') continue
    const rec = raw as Record<string, unknown>
    const tag = typeof rec.tag === 'string' ? rec.tag.trim() : ''
    if (ALWAYS_CALLBACK_TAGS.has(tag)) return true
    if (tag === 'button' && isCallbackTriggeringButton(rec)) return true

    for (const key of ['elements', 'columns', 'actions', 'fields', 'extra']) {
      const child = rec[key]
      if (child !== undefined && child !== null) {
        stack.push({ node: child, depth: current.depth + 1 })
      }
    }
  }

  return false
}

function cardContainsText(card: Record<string, unknown>, needle: string): boolean {
  const body =
    card.body && typeof card.body === 'object' && !Array.isArray(card.body)
      ? (card.body as Record<string, unknown>)
      : undefined
  const list = Array.isArray(body?.elements)
    ? body.elements
    : Array.isArray(card.elements)
      ? card.elements
      : []
  for (const el of list) {
    if (!el || typeof el !== 'object') continue
    const rec = el as Record<string, unknown>
    if (typeof rec.content === 'string' && rec.content.includes(needle)) return true
    const text = rec.text as { content?: unknown } | undefined
    if (typeof text?.content === 'string' && text.content.includes(needle)) return true
  }
  return false
}

function sanitizeBriefReason(raw?: string): string | undefined {
  if (!raw?.trim()) return undefined
  const clean = redactSecretsAndPii(raw).replace(/\s+/g, ' ').trim()
  if (!clean) return undefined
  return clean.length > 120 ? `${clean.slice(0, 119)}…` : clean
}

/**
 * Builds the concise, actionable Markdown guidance shown at the bottom of
 * interactive cards when `card.action.trigger` is confirmed missing on the bot.
 */
export function buildCardCallbackGuideMarkdown(options: CardCallbackGuideOptions): string {
  const callbackStatus = options.callbackStatus
  const consoleUrl =
    callbackStatus?.consoleUrl ||
    buildOpenPlatformCallbackUrl(options.larkAppId, options.consoleOrigin)
  const isWebhook = callbackStatus?.callbackType === 'webhook'
  const reason = sanitizeBriefReason(callbackStatus?.autoSyncError)
  const nonConsoleSource =
    callbackStatus?.createSource &&
    callbackStatus.createSource !== 'developer_console' &&
    callbackStatus.createSource !== 'unknown'
      ? callbackStatus.createSource
      : undefined

  const lines: string[] = [
    `⚠️ **${GUIDE_MARKER_PHRASE}（\`${CARD_ACTION_TRIGGER_CALLBACK}\`）**，直接点击上方按钮会被飞书拦截；弹窗内「立即配置」常因权限或租户不匹配显示“应用不存在”，请按以下步骤操作：`,
    `1. 请**应用创建者/开发者**在浏览器打开 [飞书开放平台 · 回调配置](${consoleUrl})（若仍提示“应用不存在”，先在页面左上角切回创建该应用的企业租户）`,
    isWebhook
      ? `2. 当前为 Webhook 模式，请在 **事件与回调 → 回调配置** 将订阅方式切为 **使用长连接接收回调**，点击 **添加回调** 勾选 **卡片回传交互（\`${CARD_ACTION_TRIGGER_CALLBACK}\`）**`
      : `2. 在 **事件与回调 → 回调配置** 中将订阅方式设为 **使用长连接接收回调**，点击 **添加回调** 勾选 **卡片回传交互（\`${CARD_ACTION_TRIGGER_CALLBACK}\`）**`,
    '3. 进入 **版本管理与发布 → 创建版本并发布**，生效后即可直接点击卡片按钮',
  ]

  if (nonConsoleSource) {
    lines.push(
      `注：当前应用创建来源为 \`${nonConsoleSource}\`，若开放平台无法修改回调，建议改用 WorkMate 控制台「开放平台全自动创建」新建自建应用。`,
    )
  }
  if (reason) {
    lines.push(`*自动补配未生效原因：${reason}*`)
  }
  if (options.hasWorkmateFallback) {
    lines.push('💡 本次可直接点击「在 WorkMate 查看上下文」前往控制台处理，无需等待回调配置。')
  } else {
    lines.push('💡 也可在 WorkMate 控制台扫码登录飞书开放平台后，点击「一键配置回调」自动完成。')
  }

  return lines.join('\n')
}

/**
 * Immutably attaches unified card callback configuration guidance to any
 * interactive card when the bot's `card.action.trigger` callback is confirmed missing.
 * Non-interactive cards, status cards, and ready/unknown bots are returned unchanged.
 */
export function attachCardCallbackGuideIfNeeded(
  card: Record<string, unknown>,
  options?: CardCallbackGuideOptions,
): Record<string, unknown> {
  if (!options || options.callbackStatus?.status !== 'missing') {
    return card
  }
  if (!hasInteractiveCallbackElements(card)) {
    return card
  }
  if (cardContainsText(card, GUIDE_MARKER_PHRASE)) {
    return card
  }

  const hasWorkmateFallback =
    options.hasWorkmateFallback ?? cardContainsText(card, '在 WorkMate ')
  const guideMarkdown = buildCardCallbackGuideMarkdown({
    ...options,
    hasWorkmateFallback,
  })

  const body =
    card.body && typeof card.body === 'object' && !Array.isArray(card.body)
      ? (card.body as Record<string, unknown>)
      : undefined
  if (body && Array.isArray(body.elements)) {
    return {
      ...card,
      body: {
        ...body,
        elements: [
          ...body.elements,
          { tag: 'hr' },
          { tag: 'markdown', content: guideMarkdown },
        ],
      },
    }
  }

  if (Array.isArray(card.elements)) {
    return {
      ...card,
      elements: [
        ...card.elements,
        { tag: 'hr' },
        {
          tag: 'div',
          text: {
            tag: 'lark_md',
            content: guideMarkdown,
          },
        },
      ],
    }
  }

  return card
}
