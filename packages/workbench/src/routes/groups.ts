import { resolveEffectiveTopicBoardEnabled } from '@workmate/channel-lark'
import { assertExistingWorkingDirectory } from '../fs-browser.js'
import { inspectChatTopicSurfaceState } from '../topics/topic-surface-state.js'
import {
  assertCliGroupReadScope,
  filterGroupsForCliScope,
  resolveCliCallerScope,
} from './cli-scope.js'
import { bodyRecord, ok, type LarkRouteDefinition } from './router.js'
import { removeUnusedChatTab, tabHandoffConflict } from './topic-cleanup.js'

export const groupRoutes: readonly LarkRouteDefinition[] = [
  {
    method: 'GET',
    pattern: '/groups',
    policy: 'owner_or_cli',
    handler: ({ manager, url, request, auth }) => {
      const requestedBotId = url.searchParams.get('botId')?.trim() || undefined
      const scope = resolveCliCallerScope(manager, request, auth)
      if (scope.enforced) {
        if (scope.unresolved || !scope.botId || (requestedBotId && requestedBotId !== scope.botId)) {
          return ok({ ok: true, groups: [] })
        }
        const groups = filterGroupsForCliScope(scope, manager.store.listGroupViews(scope.botId))
        return ok({ ok: true, groups })
      }
      const groups = manager.store.listGroupViews(requestedBotId)
      return ok({ ok: true, groups })
    },
  },
  {
    method: 'GET',
    pattern: '/groups/:botId/:chatId',
    policy: 'owner_or_cli',
    handler: ({ manager, params, request, auth }) => {
      const botId = params.botId!
      const chatId = params.chatId!
      const scope = resolveCliCallerScope(manager, request, auth)
      const denied = assertCliGroupReadScope(scope, { botId, chatId, requireSameChat: false })
      if (denied) return denied
      const group = manager.store.listGroupViews(botId).find((g) => g.chatId === chatId)
      if (!group) {
        return ok({ ok: false, error: 'group_not_found' }, 404)
      }
      return ok({ ok: true, group })
    },
  },
  {
    method: 'POST',
    pattern: '/sync-chats',
    policy: 'console_admin',
    handler: async ({ manager }) => {
      const chats = await manager.syncJoinedChats()
      const groups = manager.store.listGroupViews()
      return ok({ ok: true, syncedCount: chats.length, groups })
    },
  },
  {
    method: 'GET',
    pattern: '/groups/:botId/:chatId/members',
    policy: 'owner_or_cli',
    handler: async ({ manager, url, params, request, auth }) => {
      const botId = params.botId!
      const chatId = params.chatId!
      const scope = resolveCliCallerScope(manager, request, auth)
      const denied = assertCliGroupReadScope(scope, { botId, chatId, requireSameChat: true })
      if (denied) return denied
      const rawQuery = (url.searchParams.get('q') ?? url.searchParams.get('query') ?? '')
        .trim()
        .toLowerCase()
      const skipAvatars = url.searchParams.get('includeAvatars') === '0'
      const allMembers = skipAvatars
        ? await manager.listGroupMembers(botId, chatId, { includeAvatars: false })
        : await manager.listGroupMembers(botId, chatId)
      const members = rawQuery
        ? allMembers.filter((m) =>
            [m.name, m.email ?? '', m.openId].some((field) =>
              field.toLowerCase().includes(rawQuery),
            ),
          )
        : allMembers
      return ok({ ok: true, members })
    },
  },
  {
    method: 'PUT',
    pattern: '/groups/:botId/:chatId',
    policy: 'console_admin',
    handler: async ({ manager, request, params }) => {
      const botId = params.botId!
      const chatId = params.chatId!
      const body = bodyRecord(request.body)
      if (manager.topicBoard?.isRemoving?.(chatId, botId)) {
        return ok({ ok: false, error: '正在删除数字伙伴或解绑群聊，请稍后重试' }, 409)
      }
      const tabClosing = manager.topicBoard?.isTabClosing?.(chatId)
      const existingGroup = manager.store.getGroup(botId, chatId)
      const nextWorkingDir =
        typeof body.workingDir === 'string' ? body.workingDir : existingGroup?.workingDir ?? ''
      const nextEnabled =
        typeof body.enabled === 'boolean' ? body.enabled : existingGroup?.enabled ?? true
      if (nextWorkingDir.trim()) {
        assertExistingWorkingDirectory(nextWorkingDir)
      } else if (nextEnabled) {
        const bot = manager.store.getBot(botId)
        if (bot) {
          assertExistingWorkingDirectory(bot.defaultWorkingDir, '继承的智能体工作目录')
        }
      }
      const prevBoard = manager.store.topicBoardRepo?.getBoard?.(chatId)
      const prevSurface = inspectChatTopicSurfaceState(manager.store, chatId)
      const prevSelfBot = manager.store.getBot(botId)
      const prevSelfBoard = Boolean(
        prevSelfBot?.enabled && resolveEffectiveTopicBoardEnabled(prevSelfBot, existingGroup),
      )
      const { syncLocalPeers, ...groupPatch } = body
      const saved = manager.store.upsertGroup({ ...groupPatch, botId, chatId }, { preventTabEnable: tabClosing })
      manager.cancelDisabledTurns?.(botId, chatId)
      await manager.syncGroupWorkspace(botId, chatId)
      const syncedLocalBotIds =
        syncLocalPeers === true && saved.collab
          ? await manager.peerCollab.syncLocalPeerGroupConfigs(botId, chatId, saved.collab)
          : []
      for (const peerBotId of syncedLocalBotIds) {
        await manager.syncGroupWorkspace(peerBotId, chatId).catch(() => {})
      }
      // The saved policy applies even when remote cleanup fails or takes time.
      manager.sessionViewer?.invalidateAccess()
      const nextSurface = inspectChatTopicSurfaceState(manager.store, chatId)
      const shouldUnpinBoard =
        !nextSurface.anyBoardEnabled &&
        (prevSurface.anyBoardEnabled ||
          prevSelfBoard ||
          (prevBoard && manager.store.topicBoardRepo.needsPinCleanup(prevBoard)))
      const cleanup = shouldUnpinBoard
        ? await manager.topicBoard?.unpinBoard(chatId, botId)
        : undefined
      const pinError = shouldUnpinBoard && !cleanup?.ok ? cleanup?.error || '看板 Pin 尚未清理' : undefined
      const tabError = tabClosing ? undefined : await removeUnusedChatTab(
        manager.topicBoard, manager.store.topicBoardRepo?.getBoard?.(chatId), nextSurface, botId,
      )
      const error = [pinError, tabError].filter(Boolean).join('。')
      if (error) {
        return ok({ ok: false, error: `群配置已保存。${error}，请重试`, warning: cleanup?.warning }, 409)
      }
      return ok({
        ok: true,
        group: saved,
        ...(cleanup?.warning ? { warning: cleanup.warning } : {}),
        ...(syncedLocalBotIds.length > 0 ? { syncedLocalBotIds } : {}),
        listenerTemplates: manager.store.listListenerTemplates(),
      })
    },
  },
  {
    method: 'DELETE',
    pattern: '/groups/:botId/:chatId',
    policy: 'console_admin',
    handler: async ({ manager, params }) => {
      const botId = params.botId!
      const chatId = params.chatId!
      if (!manager.store.getGroup(botId, chatId)) {
        return ok({ ok: false, error: 'group_not_found' }, 404)
      }
      const removal = manager.topicBoard?.beginRemoval?.(botId, chatId)
      if (removal === null) {
        return ok({ ok: false, error: '看板操作进行中，已保留配置，请稍后重试' }, 409)
      }
      const cleanupService = removal ?? manager.topicBoard
      try {
        const remaining = inspectChatTopicSurfaceState(manager.store, chatId, botId)
        const board = manager.store.topicBoardRepo.getBoard(chatId)
        const conflict = tabHandoffConflict(manager.store.topicBoardRepo, board, botId, remaining)
        if (conflict) return ok({ ok: false, error: conflict }, 409)
        const needsCleanup = board && manager.store.topicBoardRepo.needsPinCleanup(board)
        if (needsCleanup && !remaining.anyBoardEnabled && !cleanupService) {
          return ok({ ok: false, error: '看板服务不可用，未解绑群聊，请稍后重试' }, 503)
        }
        // Also cancel any pending first publication when the last binding disappears.
        const cleanup = !remaining.anyBoardEnabled && (!remaining.anyGroupBound || needsCleanup)
          ? await cleanupService?.unpinBoard(chatId, botId)
          : undefined
        if (cleanup && !cleanup.ok) {
          return ok({ ok: false, error: `未解绑群聊。${cleanup.error}，请重试`, warning: cleanup.warning }, 409)
        }
        const tabError = await removeUnusedChatTab(cleanupService, board, remaining, botId)
        if (tabError) {
          return ok({ ok: false, error: `未解绑群聊。${tabError}，请重试`, warning: cleanup?.warning }, 409)
        }
        const deleted = manager.store.deleteGroup(botId, chatId)
        manager.cancelDisabledTurns?.(botId, chatId)
        manager.sessionViewer?.invalidateAccess()
        if (!deleted) return ok({ ok: false, error: 'group_not_found' }, 404)
        return ok({ ok: true, ...(cleanup?.warning ? { warning: cleanup.warning } : {}) })
      } finally {
        removal?.release()
      }
    },
  },
]
