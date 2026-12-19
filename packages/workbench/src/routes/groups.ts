import {
  resolveEffectiveTopicBoardEnabled,
  resolveEffectiveTopicChatTabEnabled,
} from '@workmate/channel-lark'
import { assertExistingWorkingDirectory } from '../fs-browser.js'
import type { LarkBridgeStore } from '../store.js'
import {
  assertCliGroupReadScope,
  filterGroupsForCliScope,
  resolveCliCallerScope,
} from './cli-scope.js'
import { bodyRecord, ok, type LarkRouteDefinition } from './router.js'

function inspectChatTopicSurfaceState(
  store: LarkBridgeStore,
  chatId: string,
): { readonly anyBoardEnabled: boolean; readonly anyChatTabEnabled: boolean } {
  let anyBoardEnabled = false
  let anyChatTabEnabled = false
  for (const grp of store.listGroups()) {
    if (grp.chatId !== chatId) continue
    const bot = store.getBot(grp.botId)
    if (!bot || !bot.enabled) continue
    const effective =
      typeof store.getEffectiveGroup === 'function' ? store.getEffectiveGroup(bot.id, chatId) : grp
    if (!effective || !effective.enabled) continue
    if (resolveEffectiveTopicBoardEnabled(bot, effective)) anyBoardEnabled = true
    if (resolveEffectiveTopicChatTabEnabled(bot, effective)) anyChatTabEnabled = true
  }
  return { anyBoardEnabled, anyChatTabEnabled }
}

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
      const prevSelfTab = Boolean(
        prevSelfBot?.enabled && resolveEffectiveTopicChatTabEnabled(prevSelfBot, existingGroup),
      )
      const { syncLocalPeers, ...groupPatch } = body
      const saved = manager.store.upsertGroup({ ...groupPatch, botId, chatId })
      manager.cancelDisabledTurns?.(botId, chatId)
      await manager.syncGroupWorkspace(botId, chatId)
      const syncedLocalBotIds =
        syncLocalPeers === true && saved.collab
          ? await manager.peerCollab.syncLocalPeerGroupConfigs(botId, chatId, saved.collab)
          : []
      for (const peerBotId of syncedLocalBotIds) {
        await manager.syncGroupWorkspace(peerBotId, chatId).catch(() => {})
      }
      const nextSurface = inspectChatTopicSurfaceState(manager.store, chatId)
      const shouldUnpinBoard =
        !nextSurface.anyBoardEnabled &&
        (prevSurface.anyBoardEnabled ||
          prevSelfBoard ||
          Boolean(prevBoard?.boardMessageId) ||
          Boolean(prevBoard?.pinnedMode && prevBoard.pinnedMode !== 'none'))
      if (shouldUnpinBoard) {
        await manager.topicBoard?.unpinBoard?.(chatId, botId).catch(() => {})
      }
      const shouldRemoveChatTab =
        !nextSurface.anyChatTabEnabled &&
        (prevSurface.anyChatTabEnabled ||
          prevSelfTab ||
          Boolean(prevBoard?.chatTabId) ||
          Boolean(prevBoard?.chatTabUrl))
      if (shouldRemoveChatTab) {
        await manager.topicBoard?.removeChatTab?.(chatId, botId).catch(() => {})
      }
      manager.sessionViewer?.invalidateAccess()
      return ok({
        ok: true,
        group: saved,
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
      const prevBoard = manager.store.topicBoardRepo?.getBoard?.(chatId)
      const deleted = manager.store.deleteGroup(botId, chatId)
      manager.cancelDisabledTurns?.(botId, chatId)
      if (deleted) {
        const remainingForChat = manager.store.listGroups().filter((g) => g.chatId === chatId)
        if (remainingForChat.length === 0) {
          await manager.topicBoard?.unpinBoard?.(chatId, botId).catch(() => {})
          await manager.topicBoard?.removeChatTab?.(chatId, botId).catch(() => {})
          manager.store.topicBoardRepo?.deleteBoard?.(chatId)
        } else if (prevBoard) {
          const nextSurface = inspectChatTopicSurfaceState(manager.store, chatId)
          if (!nextSurface.anyBoardEnabled && (prevBoard.boardMessageId || prevBoard.pinnedMode !== 'none')) {
            await manager.topicBoard?.unpinBoard?.(chatId, botId).catch(() => {})
          }
          if (!nextSurface.anyChatTabEnabled && (prevBoard.chatTabId || prevBoard.chatTabUrl)) {
            await manager.topicBoard?.removeChatTab?.(chatId, botId).catch(() => {})
          }
        }
      }
      manager.sessionViewer?.invalidateAccess()
      return ok(
        deleted ? { ok: true } : { ok: false, error: 'group_not_found' },
        deleted ? 200 : 404,
      )
    },
  },
]
