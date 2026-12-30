import type { StreamingAppsFrame } from '@workmate/apps/stream-apps'
import { randomBytes } from 'node:crypto'
import {
  isUserAllowedForP2p, appsLinks, type InboundLarkMessage, type SendLarkReplyResult, type SendLarkReplyOptions,
} from '@workmate/channel-lark'
import { confirmedParts, appsReplyAnchor } from './audience.js'
import { AppsStreamHub, type AppsStreamEvent } from './stream-hub.js'
import { appsPreviewEnabled } from './policy.js'
import type { LarkBridgeStore } from '../store.js'

type Store = Pick<LarkBridgeStore, 'getBot' | 'getEffectiveGroup' | 'getBindingBySessionId' | 'getManagedSession'>
interface Grant {
  readonly key: symbol
  readonly allowed: () => boolean
  confirmed: boolean
}

// A preview is a process-local, read-only capability. It has no mapping to a
// published apps, and is never accepted by the answer repository.
export class AppsPreviews {
  private readonly hub = new AppsStreamHub()
  // Each entry owns one bounded hub slot and is removed with that slot.
  private readonly grants = new Map<string, Grant>()

  constructor(private readonly store: Store, private readonly origin: () => string,
    private readonly shutdown: AbortSignal,
    private readonly recalled: (msg: InboundLarkMessage, ids: readonly string[]) => boolean) {}

  admitted(msg: InboundLarkMessage, session: string) {
    if (this.shutdown.aborted || msg.senderType !== 'user' || !msg.senderOpenId?.trim() || msg.senderOpenId.trim() !== msg.senderOpenId || msg.localBusSynthetic) return false
    const bot = this.store.getBot(msg.botId)
    if (!bot || !appsPreviewEnabled(bot, msg, this.store)) return false
    const bound = this.store.getBindingBySessionId(session)
    if (msg.chatType === 'p2p' && (bound?.userOpenId !== msg.senderOpenId ||
        !isUserAllowedForP2p(bot, msg.senderOpenId, msg.senderType))) return false
    const managed = this.store.getManagedSession(session)
    return !!bound && bound.sessionId === session && bound.botId === msg.botId && bound.chatId === msg.chatId &&
      bound.larkAppId === msg.larkAppId && bound.chatType === msg.chatType &&
      (!managed || (!managed.archivedAtMs && managed.botId === msg.botId && managed.sessionId === session && managed.chatId === msg.chatId))
  }

  open(msg: InboundLarkMessage, session: string, mode: SendLarkReplyOptions['replyMode'],
    signal: AbortSignal, current: () => boolean, onRecall?: () => void) {
    const ids = [msg.messageId, appsReplyAnchor(msg, mode)]
    const allowed = () => {
      if (this.recalled(msg, ids)) {
        onRecall?.()
        return false
      }
      return !signal.aborted && current() && this.admitted(msg, session)
    }
    if (!allowed()) return
    const id = randomBytes(24).toString('base64url')
    const entry = { origin: this.origin(), id }
    appsLinks(entry)
    const key = this.hub.open(AbortSignal.any([this.shutdown, signal]), () => this.grants.delete(id))
    if (!key) return
    const grant: Grant = { key, allowed, confirmed: false }
    this.grants.set(id, grant)
    const valid = () => this.valid(id, grant)
    return {
      entry, valid,
      confirm: (receipt: SendLarkReplyResult) => {
        const parts = confirmedParts(msg, mode, [receipt])
        if (!parts || grant.confirmed) return false
        ids.push(...parts)
        grant.confirmed = valid()
        return grant.confirmed
      },
      paint: (frame: StreamingAppsFrame) => {
        if (valid()) this.hub.paint(key, frame)
        return !!this.hub.snapshot(key)
      },
      frame: (text: string) => {
        if (valid()) this.hub.frame(key, text)
        return !!this.hub.snapshot(key)
      },
      commit: () => this.hub.commit(key),
      revoke: () => this.hub.revoke(key),
    }
  }

  private valid(id: string, grant: Grant) {
    if (this.grants.get(id) !== grant) return false
    try {
      if (grant.allowed()) return true
    } catch {
      // A heartbeat can run outside the turn. Fail closed for every reader of this grant.
      process.emitWarning('Apps预览权限复核失败，已撤销本次预览')
    }
    this.hub.revoke(grant.key)
    return false
  }

  dispose() { this.hub.dispose() }

  recheck() {
    for (const [id, grant] of this.grants) this.valid(id, grant)
  }

  subscribe(id: string, signal: AbortSignal, emit: (event: AppsStreamEvent) => void) {
    const grant = this.grants.get(id)
    if (!grant?.confirmed || !this.valid(id, grant)) return
    const off = this.hub.subscribe(grant.key, emit, signal)
    if (off) return { off, valid: () => this.valid(id, grant) }
  }
}

export type AppsPreview = NonNullable<ReturnType<AppsPreviews['open']>>
