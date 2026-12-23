import { buildFeishuThreadAppLink, type TopicStatus } from '@workmate/channel-lark'
import { resolveCliCallerScope } from './cli-scope.js'
import { bodyRecord, ok, type LarkRouteDefinition } from './router.js'

function parseTopicStatus(raw: string | null | undefined): TopicStatus | undefined {
  const clean = raw?.trim().toLowerCase()
  if (clean === 'active' || clean === 'waiting' || clean === 'done') return clean
  return undefined
}

export const topicRoutes: readonly LarkRouteDefinition[] = [
  {
    method: 'GET',
    pattern: '/topics',
    policy: 'owner_or_cli',
    handler: ({ manager, url, request, auth }) => {
      const requestedChatId = url.searchParams.get('chatId')?.trim() || undefined
      const requestedBotId = url.searchParams.get('botId')?.trim() || undefined
      const status = parseTopicStatus(url.searchParams.get('status'))
      const q = (url.searchParams.get('q') ?? url.searchParams.get('query') ?? '').trim() || undefined
      const rawLimit = url.searchParams.get('limit')
      const parsedLimit = rawLimit && rawLimit.trim() ? Number(rawLimit) : undefined
      const limit =
        parsedLimit !== undefined && Number.isFinite(parsedLimit) && parsedLimit > 0
          ? Math.min(Math.floor(parsedLimit), 100)
          : 50

      const scope = resolveCliCallerScope(manager, request, auth)
      let chatId = requestedChatId
      let botId = requestedBotId
      if (scope.enforced) {
        if (scope.unresolved || !scope.botId) {
          return ok({ ok: true, topics: [], counts: { active: 0, waiting: 0, done: 0 }, boards: [] })
        }
        if (scope.isDreaming) {
          if (requestedBotId && requestedBotId !== scope.botId) {
            return ok({ ok: true, topics: [], counts: { active: 0, waiting: 0, done: 0 }, boards: [] })
          }
          botId = scope.botId
        } else if (scope.chatId) {
          if (requestedChatId && requestedChatId !== scope.chatId) {
            return ok({ ok: true, topics: [], counts: { active: 0, waiting: 0, done: 0 }, boards: [] })
          }
          chatId = scope.chatId
        } else {
          if (requestedBotId && requestedBotId !== scope.botId) {
            return ok({ ok: true, topics: [], counts: { active: 0, waiting: 0, done: 0 }, boards: [] })
          }
          botId = scope.botId
        }
      }

      const records = manager.store.topicRepo.listTopics({
        ...(chatId ? { chatId } : {}),
        ...(botId ? { botId } : {}),
        ...(status ? { status } : {}),
        ...(q ? { query: q } : {}),
        limit,
      })
      const counts = manager.store.topicRepo.countTopics({
        ...(chatId ? { chatId } : {}),
        ...(botId ? { botId } : {}),
        ...(q ? { query: q } : {}),
      })

      const botNameById = new Map<string, string>()
      for (const b of manager.store.listBots()) {
        botNameById.set(b.id, b.name)
      }
      const chatNameById = new Map<string, string>()
      for (const g of manager.store.listGroups()) {
        if (g.chatName?.trim() && !chatNameById.has(g.chatId)) {
          chatNameById.set(g.chatId, g.chatName.trim())
        }
      }

      const topics = records.map((t) => {
        let chatName = chatNameById.get(t.chatId) ?? ''
        if (!chatName) {
          chatName =
            manager.store.targetResolver?.resolveChatTarget?.(t.ownerBotId, t.chatId, {
              chatType: 'group',
            })?.chatName ?? ''
          if (chatName) chatNameById.set(t.chatId, chatName)
        }
        const ownerBotName = botNameById.get(t.ownerBotId) ?? t.ownerBotId
        const threadUrl = buildFeishuThreadAppLink(t.chatId, t.threadId)
        const sessionUrl = t.latestSessionId
          ? manager.sessionWebUrl(t.latestSessionId, { allowGuestViewer: false })
          : undefined
        return {
          ...t,
          chatName: chatName || t.chatId,
          ownerBotName,
          ...(threadUrl ? { threadUrl } : {}),
          ...(sessionUrl ? { sessionUrl } : {}),
        }
      })

      const rawBoards = manager.store.topicBoardRepo.listBoards(botId)
      const boards = chatId ? rawBoards.filter((b) => b.chatId === chatId) : rawBoards
      return ok({ ok: true, topics, counts, boards })
    },
  },
  {
    method: 'POST',
    pattern: '/topics/rename',
    policy: 'console_admin',
    handler: ({ manager, request }) => {
      const body = bodyRecord(request.body)
      const chatId = typeof body.chatId === 'string' ? body.chatId.trim() : ''
      const topicAnchor = typeof body.topicAnchor === 'string' ? body.topicAnchor.trim() : ''
      const rawTitle = typeof body.title === 'string' ? body.title : ''
      const botId = typeof body.botId === 'string' ? body.botId.trim() : ''
      if (!chatId || !topicAnchor) {
        return ok({ ok: false, error: 'chat_id_and_topic_anchor_required' }, 400)
      }
      const existing = manager.store.topicRepo.getTopic(chatId, topicAnchor)
      if (!existing) {
        return ok({ ok: false, error: 'topic_not_found' }, 404)
      }
      const res = manager.topics.renameTopic({
        chatId,
        topicAnchor,
        botId: botId || existing.ownerBotId,
        rawTitle,
      })
      if (!res.ok) {
        return ok({ ok: false, error: res.error }, 400)
      }
      return ok({ ok: true, topic: res.topic })
    },
  },
  {
    method: 'POST',
    pattern: '/topics/status',
    policy: 'console_admin',
    handler: async ({ manager, request }) => {
      const body = bodyRecord(request.body)
      const chatId = typeof body.chatId === 'string' ? body.chatId.trim() : ''
      const topicAnchor = typeof body.topicAnchor === 'string' ? body.topicAnchor.trim() : ''
      const nextStatus = typeof body.status === 'string' ? body.status.trim().toLowerCase() : ''
      const botId = typeof body.botId === 'string' ? body.botId.trim() : ''
      if (!chatId || !topicAnchor || (nextStatus !== 'done' && nextStatus !== 'active')) {
        return ok({ ok: false, error: 'invalid_topic_status_request' }, 400)
      }
      const existing = manager.store.topicRepo.getTopic(chatId, topicAnchor)
      if (!existing) {
        return ok({ ok: false, error: 'topic_not_found' }, 404)
      }
      if (nextStatus === 'done') {
        const updated = await manager.topics.markDone({
          chatId,
          topicAnchor,
          botId: botId || existing.ownerBotId,
          reason: 'console_done',
        })
        if (updated) {
          await manager.unbindTopicSession(updated).catch(() => {})
        }
        return ok({ ok: true, topic: updated })
      }
      const updated = await manager.topics.reopenTopic({
        chatId,
        topicAnchor,
        reason: 'console_reopen',
      })
      return ok({ ok: true, topic: updated })
    },
  },
  {
    method: 'POST',
    pattern: '/groups/:botId/:chatId/topic-board/sync',
    policy: 'console_admin',
    handler: async ({ manager, params, request }) => {
      const botId = params.botId?.trim() ?? ''
      const chatId = params.chatId?.trim() ?? ''
      if (!botId || !chatId) {
        return ok({ ok: false, error: 'bot_and_chat_required' }, 400)
      }
      const body = bodyRecord(request.body)
      const action = typeof body.action === 'string' ? body.action.trim().toLowerCase() : 'sync'
      const result =
        action === 'unpin'
          ? await manager.topicBoard.unpinBoard(chatId, botId)
          : await manager.topicBoard.syncBoardNow(chatId, botId, {
              forceNewCard: body.forceNewCard === true,
            })
      return ok(result, result.ok ? 200 : 400)
    },
  },
  {
    method: 'POST',
    pattern: '/groups/:botId/:chatId/topic-tab/verify',
    policy: 'console_admin',
    handler: async ({ manager, params, request }) => {
      const botId = params.botId?.trim()
      const chatId = params.chatId?.trim()
      const { confirmAbsent, confirmDeleted } = bodyRecord(request.body)
      const code = confirmAbsent !== undefined ? confirmAbsent : confirmDeleted
      if (!botId || !chatId || (confirmAbsent !== undefined && confirmDeleted !== undefined) ||
          (code !== undefined && (typeof code !== 'string' || !code.trim()))) {
        return ok({ ok: false, error: 'invalid_tab_verification_request' }, 400)
      }
      const result = await manager.topicBoard.verifyTabOperation(chatId, botId, code === undefined ? undefined : {
        operation: confirmAbsent !== undefined ? 'create' : 'delete', code: code.trim(),
      })
      return ok(result, result.ok ? 200 : 409)
    },
  },
  {
    method: 'POST',
    pattern: '/groups/:botId/:chatId/topic-tab/sync',
    policy: 'console_admin',
    handler: async ({ manager, params, request }) => {
      const botId = params.botId?.trim() ?? ''
      const chatId = params.chatId?.trim() ?? ''
      if (!botId || !chatId) {
        return ok({ ok: false, error: 'bot_and_chat_required' }, 400)
      }
      const body = bodyRecord(request.body)
      const action = typeof body.action === 'string' ? body.action.trim().toLowerCase() : 'sync'
      const result =
        action === 'remove'
          ? await manager.topicBoard.removeChatTab(chatId, botId)
          : await manager.topicBoard.syncChatTab(chatId, botId)
      return ok(result, result.ok ? 200 : 400)
    },
  },
]
