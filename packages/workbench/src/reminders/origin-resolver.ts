import type { LarkBotConfig, LarkReminderOrigin } from '@workmate/channel-lark'
import { classifyExecutingTurnActor } from '../identity/turn-actor.js'
import type { CreateReminderInput, ReminderServiceHost } from '../reminder-service.js'
import { extractThreadReplyMessageId, readPersistedLarkOrigin } from '../session-origin.js'
import type { LarkOriginRecord } from '../types.js'

type ExecutingTurnCtx = NonNullable<
  ReturnType<NonNullable<ReminderServiceHost['getExecutingTurnContext']>>
>

export interface ResolvedCreatorIdentity {
  readonly createdByUnionId?: string
  readonly createdByOpenId?: string
  readonly createdByName?: string
}

export function resolveCreatorIdentityFromTurn(
  host: Pick<ReminderServiceHost, 'resolveCanonicalMemberId'>,
  botId: string,
  input: CreateReminderInput,
  executingTurn: ExecutingTurnCtx | undefined,
): ResolvedCreatorIdentity {
  const explicitUnion = input.createdByUnionId?.trim() || undefined
  const explicitOpen = input.createdByOpenId?.trim() || undefined
  const explicitName = input.createdByName?.trim() || undefined
  if (explicitUnion || explicitOpen) {
    const canonical = host.resolveCanonicalMemberId?.({
      botId,
      ...(explicitUnion ? { unionId: explicitUnion } : {}),
      ...(explicitOpen ? { openId: explicitOpen } : {}),
      ...(explicitName ? { displayName: explicitName } : {}),
    })
    return {
      ...(canonical?.unionId || explicitUnion
        ? { createdByUnionId: canonical?.unionId ?? explicitUnion }
        : {}),
      ...(explicitOpen ? { createdByOpenId: explicitOpen } : {}),
      ...(canonical?.displayName || explicitName
        ? { createdByName: canonical?.displayName ?? explicitName }
        : {}),
    }
  }

  if (!executingTurn) return {}
  const classified = classifyExecutingTurnActor(executingTurn)
  if (classified.kind !== 'human') return {}
  const sourceUnionId = classified.unionId
  const sourceOpenId = classified.openId
  const sourceName = classified.displayName
  if (!sourceUnionId && !sourceOpenId) return {}

  const canonical = host.resolveCanonicalMemberId?.({
    botId: executingTurn.botId || botId,
    ...(sourceUnionId ? { unionId: sourceUnionId } : {}),
    ...(sourceOpenId ? { openId: sourceOpenId } : {}),
    ...(sourceName ? { displayName: sourceName } : {}),
  })
  return {
    ...(canonical?.unionId || sourceUnionId
      ? { createdByUnionId: canonical?.unionId ?? sourceUnionId }
      : {}),
    ...(sourceOpenId ? { createdByOpenId: sourceOpenId } : {}),
    ...(canonical?.displayName || sourceName
      ? { createdByName: canonical?.displayName ?? sourceName }
      : {}),
  }
}

async function resolveSessionOriginRecord(
  host: ReminderServiceHost,
  sid: string,
  executingTurn: ExecutingTurnCtx | undefined,
): Promise<LarkOriginRecord | undefined> {
  const binding = host.store.listBindings().find((b) => b.sessionId === sid)
  if (executingTurn) {
    const bot = host.store.getBot(executingTurn.botId)
    const isP2p = executingTurn.chatType === 'p2p'
    return {
      botId: executingTurn.botId,
      botName: bot?.name ?? binding?.botName ?? executingTurn.botId,
      larkAppId: bot?.larkAppId ?? executingTurn.larkAppId,
      chatType: isP2p ? 'p2p' : 'group',
      chatId: executingTurn.chatId,
      ...(executingTurn.chatName
        ? { chatName: executingTurn.chatName }
        : binding?.chatName
          ? { chatName: binding.chatName }
          : {}),
      ...(executingTurn.replyToMessageId ? { replyToMessageId: executingTurn.replyToMessageId } : {}),
      ...(binding?.userOpenId
        ? { userOpenId: binding.userOpenId }
        : isP2p && executingTurn.senderOpenId
          ? { userOpenId: executingTurn.senderOpenId }
          : {}),
      ...(binding?.userName
        ? { userName: binding.userName }
        : isP2p && executingTurn.senderName
          ? { userName: executingTurn.senderName }
          : {}),
      workspaceName: binding?.workspaceName ?? '',
      routeKey: executingTurn.routeKey,
      trigger: binding?.trigger ?? 'mention',
    }
  }
  if (binding) {
    const isP2p = binding.chatType === 'p2p' || binding.trigger === 'p2p'
    const threadReply = extractThreadReplyMessageId(binding.routeKey, binding.aliasRouteKeys)
    return {
      botId: binding.botId,
      botName: binding.botName ?? binding.botId,
      larkAppId: binding.larkAppId,
      chatType: isP2p ? 'p2p' : 'group',
      chatId: binding.chatId,
      ...(binding.chatName ? { chatName: binding.chatName } : {}),
      ...(threadReply ? { replyToMessageId: threadReply } : {}),
      ...(binding.userOpenId ? { userOpenId: binding.userOpenId } : {}),
      ...(binding.userName ? { userName: binding.userName } : {}),
      workspaceName: binding.workspaceName,
      routeKey: binding.routeKey,
      trigger: binding.trigger,
    }
  }
  return readPersistedLarkOrigin(host.ctx, sid)
}

async function buildP2pReminderOrigin(input: {
  readonly host: ReminderServiceHost
  readonly bot: LarkBotConfig
  readonly createInput: CreateReminderInput
  readonly sid?: string
  readonly explicitChat?: string
  readonly userOpenId: string
  readonly sessionOrigin?: LarkOriginRecord
  readonly executingTurn?: ExecutingTurnCtx
}): Promise<LarkReminderOrigin> {
  const { host, bot, createInput, sid, explicitChat, userOpenId, sessionOrigin, executingTurn } = input
  const sameP2pSession =
    sessionOrigin?.chatType === 'p2p' && sessionOrigin.userOpenId === userOpenId
  const p2pBinding =
    typeof host.store.listBindings === 'function'
      ? host.store
          .listBindings()
          .find(
            (b) =>
              b.botId === bot.id &&
              (b.chatType === 'p2p' || b.trigger === 'p2p') &&
              b.userOpenId === userOpenId &&
              b.chatId &&
              b.chatId !== 'dream:internal',
          )
      : undefined
  const p2pChatId =
    explicitChat ||
    (sameP2pSession && sessionOrigin?.chatId && sessionOrigin.chatId !== 'dream:internal'
      ? sessionOrigin.chatId
      : undefined) ||
    p2pBinding?.chatId
  const userName =
    createInput.userName?.trim() ||
    (sameP2pSession ? sessionOrigin?.userName : undefined) ||
    p2pBinding?.userName ||
    host.store.resolveSenderName?.(bot.id, userOpenId) ||
    (await host.resolveMemberName?.(bot.id, p2pChatId ?? '', userOpenId).catch(() => undefined))
  const creator = resolveCreatorIdentityFromTurn(host, bot.id, createInput, executingTurn)
  const p2pFallback =
    !creator.createdByUnionId && !creator.createdByOpenId
      ? host.resolveCanonicalMemberId?.({
          botId: bot.id,
          openId: userOpenId,
          ...(userName ? { displayName: userName } : {}),
        })
      : undefined
  const createdByUnionId = creator.createdByUnionId ?? p2pFallback?.unionId
  const createdByOpenId = creator.createdByOpenId ?? userOpenId
  const createdByName = creator.createdByName ?? p2pFallback?.displayName ?? userName
  return {
    botId: bot.id,
    botName: bot.name,
    larkAppId: bot.larkAppId,
    chatType: 'p2p',
    ...(p2pChatId ? { chatId: p2pChatId } : {}),
    deliveryMode: 'p2p',
    userOpenId,
    ...(userName ? { userName } : {}),
    ...(sid ? { sourceSessionId: sid } : {}),
    ...(createdByUnionId ? { createdByUnionId } : {}),
    ...(createdByOpenId ? { createdByOpenId } : {}),
    ...(createdByName ? { createdByName } : {}),
  }
}

export async function resolveReminderOrigin(input: {
  readonly host: ReminderServiceHost
  readonly createInput: CreateReminderInput
  readonly dreamingBotId?: string
}): Promise<LarkReminderOrigin> {
  const { host, createInput, dreamingBotId } = input
  const sid = createInput.sessionId?.trim() || undefined
  const executingTurn = sid ? host.getExecutingTurnContext?.(sid) : undefined
  const sessionOrigin = sid ? await resolveSessionOriginRecord(host, sid, executingTurn) : undefined

  if (dreamingBotId && createInput.botId?.trim() && createInput.botId.trim() !== dreamingBotId) {
    throw new Error(
      `当前 Dreaming 会话归属智能体 "${dreamingBotId}"，禁止跨智能体创建归属 "${createInput.botId.trim()}" 的提醒事项`,
    )
  }

  if (sid && !sessionOrigin && !dreamingBotId && !createInput.botId?.trim()) {
    throw new Error(
      `无法解析会话 "${sid}" 对应的飞书来源上下文，已拒绝回退到默认智能体以防止串路；请显式指定 --bot 与 --chat/--user`,
    )
  }

  const botId =
    createInput.botId?.trim() ||
    dreamingBotId ||
    sessionOrigin?.botId ||
    host.store.listBots().find((b) => b.enabled)?.id ||
    host.store.listBots()[0]?.id
  if (!botId) throw new Error('未找到可用智能体（请指定 botId）')
  const bot = host.store.getBot(botId)
  if (!bot) throw new Error(`未找到智能体 "${botId}"`)

  const explicitUser = createInput.userOpenId?.trim()
  const explicitChat =
    createInput.chatId?.trim() && createInput.chatId.trim() !== 'dream:internal'
      ? createInput.chatId.trim()
      : undefined

  if (
    explicitUser ||
    (!explicitChat && sessionOrigin?.chatType === 'p2p' && sessionOrigin.userOpenId)
  ) {
    return buildP2pReminderOrigin({
      host,
      bot,
      createInput,
      ...(sid ? { sid } : {}),
      ...(explicitChat ? { explicitChat } : {}),
      userOpenId: explicitUser || sessionOrigin!.userOpenId!,
      ...(sessionOrigin ? { sessionOrigin } : {}),
      ...(executingTurn ? { executingTurn } : {}),
    })
  }

  const chatId =
    explicitChat ||
    (sessionOrigin?.chatId && sessionOrigin.chatId !== 'dream:internal'
      ? sessionOrigin.chatId
      : undefined)
  if (!chatId) {
    throw new Error('请指定目标群聊（--chat oc_xxx）或私聊成员（--user ou_xxx），或在飞书会话内创建')
  }
  const replyToMessageId =
    createInput.replyToMessageId?.trim() || (!explicitChat ? sessionOrigin?.replyToMessageId : undefined)
  const deliveryMode: 'thread' | 'chat' =
    createInput.deliveryMode === 'chat'
      ? 'chat'
      : createInput.deliveryMode === 'thread' || replyToMessageId
        ? 'thread'
        : 'chat'
  const chatName = host.store.resolveChatName(bot.id, chatId) || sessionOrigin?.chatName || chatId
  const creator = resolveCreatorIdentityFromTurn(host, bot.id, createInput, executingTurn)

  return {
    botId: bot.id,
    botName: bot.name,
    larkAppId: bot.larkAppId,
    chatType: 'group',
    chatId,
    chatName,
    ...(replyToMessageId ? { replyToMessageId } : {}),
    deliveryMode,
    ...(sid ? { sourceSessionId: sid } : {}),
    ...(creator.createdByUnionId ? { createdByUnionId: creator.createdByUnionId } : {}),
    ...(creator.createdByOpenId ? { createdByOpenId: creator.createdByOpenId } : {}),
    ...(creator.createdByName ? { createdByName: creator.createdByName } : {}),
  }
}

export async function findSessionIdForReminder(
  host: Pick<ReminderServiceHost, 'ctx' | 'workspaces'>,
  reminderId: string,
): Promise<string | undefined> {
  const targetRoute = `reminder:${reminderId}`
  const candidateIds = host.workspaces.listWorkspaceSessionIds?.() ?? []
  for (const sid of candidateIds) {
    const origin = await readPersistedLarkOrigin(host.ctx, sid)
    if (origin?.routeKey === targetRoute) return sid
  }
  return undefined
}
