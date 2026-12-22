import type * as lark from '@larksuiteoapi/node-sdk'
import type {
  DiscoveredLarkChat,
  LarkChatMember,
  LarkDirectoryUserHit,
  LarkUserSearchHit,
} from './types.js'

const RAW_FEISHU_ID_RE = /^(?:ou|on|cli)_[a-zA-Z0-9_-]+$/

export interface DirectoryCachedUserDetail {
  readonly openId: string
  readonly unionId?: string
  readonly name: string
  readonly enName?: string
  readonly email?: string
  readonly avatarUrl?: string
  readonly cachedAtMs: number
}

export interface DirectoryListChatMembersOptions {
  readonly userAccessToken?: string
  readonly userDirectoryLookup?: (
    queries: readonly string[],
  ) => Promise<readonly LarkDirectoryUserHit[]>
  readonly resolveBotAvatar?: (bot: {
    readonly openId: string
    readonly name: string
    readonly larkAppId?: string
  }) => string | Promise<string | undefined> | undefined
  readonly resolveUserDetails?: boolean
}

export interface LarkDirectoryHost {
  readonly client: lark.Client
  readonly botId: string
  readonly botName: string
  readonly larkAppId: string
  getBotOpenId(): string | undefined
  ensureBotOpenId(): Promise<void>
  getFreshCachedUser(openId: string): DirectoryCachedUserDetail | undefined
  cacheUserDetail(detail: DirectoryCachedUserDetail): void
  lookupUserDetail(
    openId: string,
    fallbackName?: string,
  ): Promise<DirectoryCachedUserDetail | undefined>
  getObservedChatBots(chatId: string): ReadonlyMap<string, string> | undefined
  rememberChatMembers(chatId: string, members: readonly LarkChatMember[]): void
  log(level: 'info' | 'warn' | 'error', message: string): void
}

export function isReadableMemberName(name: string | undefined, openId?: string): boolean {
  const clean = name?.trim() ?? ''
  if (!clean) return false
  if (openId && clean === openId.trim()) return false
  return !RAW_FEISHU_ID_RE.test(clean)
}

export async function searchDirectoryWithUserToken(
  query: string,
  userAccessToken: string,
): Promise<LarkDirectoryUserHit[]> {
  const q = query.trim()
  if (!q || !userAccessToken) return []
  const url = new URL('https://open.feishu.cn/open-apis/search/v1/user')
  url.searchParams.set('query', q)
  url.searchParams.set('page_size', '20')
  const res = await fetch(url, {
    method: 'GET',
    headers: {
      authorization: `Bearer ${userAccessToken}`,
      accept: 'application/json',
    },
  })
  if (!res.ok) return []
  const body = (await res.json()) as {
    data?: {
      users?: Array<{
        open_id?: string
        user_id?: string
        name?: string
        en_name?: string
        email?: string
        avatar?: { avatar_72?: string; avatar_240?: string; avatar_origin?: string }
      }>
    }
  }
  const out: LarkDirectoryUserHit[] = []
  for (const u of body?.data?.users ?? []) {
    const openId = u.open_id?.trim()
    if (!openId) continue
    const userId = u.user_id?.trim() || undefined
    const avatarUrl = u.avatar?.avatar_72 || u.avatar?.avatar_240 || u.avatar?.avatar_origin
    out.push({
      openId,
      ...(userId ? { userId } : {}),
      name: u.name || u.en_name || openId,
      ...(u.en_name ? { enName: u.en_name } : {}),
      ...(u.email ? { email: u.email } : {}),
      ...(avatarUrl ? { avatarUrl } : {}),
    })
  }
  return out
}

export function pickDirectoryMatch(
  member: { readonly openId: string; readonly name: string; readonly userId?: string },
  candidates: readonly LarkDirectoryUserHit[],
): LarkDirectoryUserHit | undefined {
  const byOpenId = candidates.find((c) => c.openId === member.openId && c.avatarUrl)
  if (byOpenId) return byOpenId
  if (member.userId) {
    const byUserId = candidates.find((c) => c.userId === member.userId && c.avatarUrl)
    if (byUserId) return byUserId
  }
  const exactName = candidates.filter((c) => c.name === member.name && c.avatarUrl)
  if (exactName.length === 1) return exactName[0]
  return undefined
}

const JOINED_CHAT_PAGE_SIZE = 100
const DISCOVERY_PAGE_LIMIT = 100
const SEARCH_PAGE_LIMIT = 5
const SEARCH_CHAT_LIMIT = 8

// Only discovery publishes membership. Directory search samples a few groups.
async function collectJoinedChats(
  host: LarkDirectoryHost,
  purpose: 'discovery' | 'search',
  isCurrent?: () => boolean,
): Promise<DiscoveredLarkChat[]> {
  const chats = new Map<string, DiscoveredLarkChat>()
  const cursors = new Set<string>()
  const maxPages = purpose === 'search' ? SEARCH_PAGE_LIMIT : DISCOVERY_PAGE_LIMIT
  let pageToken: string | undefined
  for (let page = 0; page < maxPages; page += 1) {
    const res = await host.client.im.chat.list({
      params: {
        page_size: JOINED_CHAT_PAGE_SIZE,
        ...(pageToken ? { page_token: pageToken } : {}),
      },
    })
    if (isCurrent && !isCurrent()) throw new Error('本次群列表查询已失效')
    if (res?.code !== 0) throw new Error('飞书群列表查询失败')
    const { items, has_more: hasMore, page_token: next } = res.data ?? {}
    if (!Array.isArray(items) || items.length > JOINED_CHAT_PAGE_SIZE || typeof hasMore !== 'boolean') {
      throw new Error('飞书群列表分页响应不完整')
    }
    for (const item of items) {
      if (typeof item?.chat_id !== 'string' || !item.chat_id.trim()) {
        throw new Error('飞书群列表缺少群标识')
      }
      chats.set(item.chat_id, {
        botId: host.botId,
        botName: host.botName,
        larkAppId: host.larkAppId,
        chatId: item.chat_id,
        name: item.name || item.chat_id,
        ...(item.description ? { description: item.description } : {}),
        ...(item.avatar ? { avatar: item.avatar } : {}),
        ...(item.owner_id ? { ownerId: item.owner_id } : {}),
      })
      if (purpose === 'search' && chats.size === SEARCH_CHAT_LIMIT) return [...chats.values()]
    }
    if (!hasMore) return [...chats.values()]
    if (typeof next !== 'string' || !next.trim()) throw new Error('飞书群列表缺少翻页标记')
    if (cursors.has(next)) throw new Error('飞书群列表翻页标记循环')
    cursors.add(next)
    pageToken = next
  }
  if (purpose === 'search') return [...chats.values()]
  throw new Error('飞书群列表超过分页上限，未完成同步')
}

export function listJoinedLarkChats(
  host: LarkDirectoryHost,
  isCurrent?: () => boolean,
): Promise<DiscoveredLarkChat[]> {
  return collectJoinedChats(host, 'discovery', isCurrent)
}

async function fetchBotsFromMembersList(
  host: LarkDirectoryHost,
  chatId: string,
  members: Map<string, LarkChatMember>,
  botAppIds: Map<string, string>,
): Promise<void> {
  const selfOpenId = host.getBotOpenId()
  try {
    let pageToken: string | undefined
    for (let page = 0; page < 5; page += 1) {
      const res = (await host.client.request({
        method: 'GET',
        url: `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/members/list`,
        params: {
          member_id_type: 'open_id',
          page_size: 100,
          ...(pageToken ? { page_token: pageToken } : {}),
        },
      })) as {
        data?: {
          bots?: Array<{ app_id?: string; member_id?: string; name?: string; avatar?: string }>
          has_more?: boolean
          page_token?: string
        }
      }
      for (const b of res?.data?.bots ?? []) {
        const botOpenId = b.member_id?.trim()
        if (!botOpenId || botOpenId === selfOpenId) continue
        const appId = b.app_id?.trim() || undefined
        if (appId) botAppIds.set(botOpenId, appId)
        members.set(botOpenId, {
          openId: botOpenId,
          name: b.name?.trim() || botOpenId,
          memberType: 'bot',
          ...(appId ? { larkAppId: appId } : {}),
          ...(b.avatar ? { avatarUrl: b.avatar } : {}),
        })
      }
      if (!res?.data?.has_more || !res?.data?.page_token) break
      pageToken = res.data.page_token
    }
  } catch {
    // Fallback to /members/bots below.
  }
}

async function fetchHumanAndAgentMembers(
  host: LarkDirectoryHost,
  chatId: string,
  options: DirectoryListChatMembersOptions,
  members: Map<string, LarkChatMember>,
): Promise<void> {
  const selfOpenId = host.getBotOpenId()
  try {
    let pageToken: string | undefined
    for (let page = 0; page < 5; page += 1) {
      const res = await host.client.im.chatMembers.get({
        path: { chat_id: chatId },
        params: {
          member_id_type: 'open_id',
          page_size: 100,
          ...(pageToken ? { page_token: pageToken } : {}),
        },
      })
      for (const item of res.data?.items ?? []) {
        const openId = item.member_id?.trim()
        if (!openId || openId === selfOpenId) continue
        const isAgent = Boolean((item as { is_agent?: boolean }).is_agent)
        if (isAgent) {
          const existingBot = members.get(openId)
          members.set(openId, {
            openId,
            name: item.name || existingBot?.name || openId,
            memberType: 'bot',
            ...(existingBot?.larkAppId ? { larkAppId: existingBot.larkAppId } : {}),
            ...(existingBot?.avatarUrl ? { avatarUrl: existingBot.avatarUrl } : {}),
          })
          continue
        }
        const detail =
          options.resolveUserDetails === false
            ? host.getFreshCachedUser(openId)
            : await host.lookupUserDetail(openId, item.name || openId)
        members.set(openId, {
          openId,
          name: detail?.name || item.name || openId,
          memberType: 'user',
          ...(detail?.avatarUrl ? { avatarUrl: detail.avatarUrl } : {}),
          ...(detail?.email ? { email: detail.email } : {}),
        })
      }
      if (!res.data?.has_more || !res.data?.page_token) break
      pageToken = res.data.page_token
    }
  } catch (err) {
    host.log(
      'warn',
      `listChatMembers(${chatId}) human members failed: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
}

async function fetchChatBotsFallback(
  host: LarkDirectoryHost,
  chatId: string,
  members: Map<string, LarkChatMember>,
  botAppIds: ReadonlyMap<string, string>,
): Promise<void> {
  const selfOpenId = host.getBotOpenId()
  try {
    let pageToken: string | undefined
    for (let page = 0; page < 3; page += 1) {
      const res = (await host.client.request({
        method: 'GET',
        url: `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/members/bots`,
        params: {
          page_size: 50,
          ...(pageToken ? { page_token: pageToken } : {}),
        },
      })) as {
        data?: {
          bots?: Array<{ bot_id?: string; bot_name?: string; avatar?: string }>
          items?: Array<{
            bot_id?: string
            bot_name?: string
            member_id?: string
            name?: string
            avatar?: string
          }>
          has_more?: boolean
          page_token?: string
        }
      }
      const list = res?.data?.bots ?? res?.data?.items ?? []
      for (const b of list) {
        const botOpenId = (b.bot_id ?? (b as { member_id?: string }).member_id ?? '').trim()
        if (!botOpenId || botOpenId === selfOpenId) continue
        const botName = (b.bot_name ?? (b as { name?: string }).name ?? botOpenId).trim()
        const existing = members.get(botOpenId)
        const appId = existing?.larkAppId ?? botAppIds.get(botOpenId)
        const avatarUrl = b.avatar || existing?.avatarUrl
        members.set(botOpenId, {
          openId: botOpenId,
          name: botName || existing?.name || botOpenId,
          memberType: 'bot',
          ...(appId ? { larkAppId: appId } : {}),
          ...(avatarUrl ? { avatarUrl } : {}),
        })
      }
      if (!res?.data?.has_more || !res?.data?.page_token) break
      pageToken = res.data.page_token
    }
  } catch (err) {
    host.log(
      'warn',
      `listChatMembers(${chatId}) bots failed: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
}

async function enrichMissingUserAvatars(
  host: LarkDirectoryHost,
  chatId: string,
  options: DirectoryListChatMembersOptions,
  members: Map<string, LarkChatMember>,
): Promise<void> {
  const missingUsers = [...members.values()].filter(
    (m) => m.memberType === 'user' && !m.avatarUrl && m.name && !m.name.startsWith('ou_'),
  )
  if (missingUsers.length === 0 || (!options.userDirectoryLookup && !options.userAccessToken)) {
    return
  }

  const userIdByName = new Map<string, string>()
  try {
    const uidRes = await host.client.im.chatMembers.get({
      path: { chat_id: chatId },
      params: { member_id_type: 'user_id', page_size: 100 },
    })
    const counts = new Map<string, number>()
    for (const it of uidRes.data?.items ?? []) {
      if (Boolean((it as { is_agent?: boolean }).is_agent) || !it.name) continue
      counts.set(it.name, (counts.get(it.name) ?? 0) + 1)
    }
    for (const it of uidRes.data?.items ?? []) {
      if (
        !Boolean((it as { is_agent?: boolean }).is_agent) &&
        it.name &&
        it.member_id &&
        counts.get(it.name) === 1
      ) {
        userIdByName.set(it.name, it.member_id.trim())
      }
    }
  } catch {
    // Optional contact:user.employee_id:readonly scope; name/openId matching still works.
  }

  const uniqueQueries = [...new Set(missingUsers.map((m) => m.name.trim()).filter(Boolean))]
  let candidates: readonly LarkDirectoryUserHit[] = []
  try {
    if (options.userDirectoryLookup) {
      candidates = await options.userDirectoryLookup(uniqueQueries)
    } else if (options.userAccessToken) {
      const batches = await Promise.all(
        uniqueQueries.map((q) =>
          searchDirectoryWithUserToken(q, options.userAccessToken!).catch(() => []),
        ),
      )
      candidates = batches.flat()
    }
  } catch {
    candidates = []
  }

  if (candidates.length === 0) return

  for (const m of missingUsers) {
    const userId = m.userId ?? userIdByName.get(m.name)
    const matched = pickDirectoryMatch(
      { openId: m.openId, name: m.name, ...(userId ? { userId } : {}) },
      candidates,
    )
    if (!matched?.avatarUrl) continue
    const enriched: DirectoryCachedUserDetail = {
      openId: m.openId,
      name: m.name,
      ...(matched.enName ? { enName: matched.enName } : {}),
      ...(matched.email || m.email ? { email: matched.email || m.email } : {}),
      avatarUrl: matched.avatarUrl,
      cachedAtMs: Date.now(),
    }
    host.cacheUserDetail(enriched)
    members.set(m.openId, {
      ...m,
      ...(userId ? { userId } : {}),
      ...(enriched.email ? { email: enriched.email } : {}),
      avatarUrl: matched.avatarUrl,
    })
  }
}

async function enrichMissingBotAvatars(
  options: DirectoryListChatMembersOptions,
  members: Map<string, LarkChatMember>,
): Promise<void> {
  if (!options.resolveBotAvatar) return
  const missingBots = [...members.values()].filter((m) => m.memberType === 'bot' && !m.avatarUrl)
  await Promise.all(
    missingBots.map(async (b) => {
      try {
        const avatarUrl = await options.resolveBotAvatar!({
          openId: b.openId,
          name: b.name,
          ...(b.larkAppId ? { larkAppId: b.larkAppId } : {}),
        })
        if (avatarUrl) {
          members.set(b.openId, { ...b, avatarUrl })
        }
      } catch {
        // Best-effort bot avatar lookup.
      }
    }),
  )
}

export async function listChatMembersAndBotsWithDirectory(
  host: LarkDirectoryHost,
  chatId: string,
  options: DirectoryListChatMembersOptions = {},
): Promise<LarkChatMember[]> {
  if (!host.getBotOpenId()) {
    await host.ensureBotOpenId().catch(() => {})
  }
  const members = new Map<string, LarkChatMember>()
  const botAppIds = new Map<string, string>()

  await fetchBotsFromMembersList(host, chatId, members, botAppIds)
  await fetchHumanAndAgentMembers(host, chatId, options, members)
  await fetchChatBotsFallback(host, chatId, members, botAppIds)

  const selfOpenId = host.getBotOpenId()
  const observed = host.getObservedChatBots(chatId)
  if (observed) {
    for (const [openId, label] of observed) {
      if (openId !== selfOpenId && !members.has(openId)) {
        members.set(openId, { openId, name: label, memberType: 'bot' })
      }
    }
  }

  await enrichMissingUserAvatars(host, chatId, options, members)
  await enrichMissingBotAvatars(options, members)

  const sorted = [...members.values()].sort((a, b) => {
    if (a.memberType !== b.memberType) return a.memberType === 'user' ? -1 : 1
    return a.name.localeCompare(b.name, 'zh-CN')
  })
  host.rememberChatMembers(chatId, sorted)
  return sorted
}

export async function searchLarkUsersWithDirectory(
  host: LarkDirectoryHost,
  query: string,
  userAccessToken?: string,
  userDirectoryLookup?: (queries: readonly string[]) => Promise<readonly LarkDirectoryUserHit[]>,
): Promise<LarkUserSearchHit[]> {
  const q = query.trim()
  const hits = new Map<string, LarkUserSearchHit>()

  if (q.startsWith('ou_')) {
    const detail = await host.lookupUserDetail(q)
    hits.set(q, {
      openId: q,
      name: detail?.name || q,
      ...(detail?.enName ? { enName: detail.enName } : {}),
      ...(detail?.email ? { email: detail.email } : {}),
      ...(detail?.avatarUrl ? { avatarUrl: detail.avatarUrl } : {}),
    })
  }

  if (q.includes('@')) {
    try {
      const res = (await host.client.request({
        method: 'POST',
        url: '/open-apis/contact/v3/users/batch_get_id',
        params: { user_id_type: 'open_id' },
        data: { emails: [q], include_resigned: false },
      })) as { data?: { user_list?: Array<{ user_id?: string; email?: string }> } }
      for (const item of res?.data?.user_list ?? []) {
        const openId = item.user_id?.trim()
        if (!openId) continue
        const detail = await host.lookupUserDetail(openId)
        hits.set(openId, {
          openId,
          name: detail?.name || q,
          email: detail?.email || item.email || q,
          ...(detail?.enName ? { enName: detail.enName } : {}),
          ...(detail?.avatarUrl ? { avatarUrl: detail.avatarUrl } : {}),
        })
      }
    } catch {
      // Optional scope; ignore if unavailable.
    }
  }

  if (userAccessToken && q) {
    try {
      const dirUsers = await searchDirectoryWithUserToken(q, userAccessToken)
      for (const u of dirUsers) {
        hits.set(u.openId, {
          openId: u.openId,
          name: u.name,
          ...(u.enName ? { enName: u.enName } : {}),
          ...(u.email ? { email: u.email } : {}),
          ...(u.avatarUrl ? { avatarUrl: u.avatarUrl } : {}),
        })
      }
    } catch {
      // Fallback to group members below.
    }
  }

  try {
    const chats = await collectJoinedChats(host, 'search')
    const selfOpenId = host.getBotOpenId()
    const qLower = q.toLowerCase()
    for (const chat of chats) {
      const members = await listChatMembersAndBotsWithDirectory(host, chat.chatId, {
        ...(userAccessToken ? { userAccessToken } : {}),
        ...(userDirectoryLookup ? { userDirectoryLookup } : {}),
      })
      for (const item of members) {
        if (item.memberType !== 'user' || item.openId === selfOpenId || hits.has(item.openId)) {
          continue
        }
        const hay = [item.name, item.email ?? '', item.openId].join(' ').toLowerCase()
        if (!qLower || hay.includes(qLower)) {
          hits.set(item.openId, {
            openId: item.openId,
            name: item.name,
            ...(item.email ? { email: item.email } : {}),
            ...(item.avatarUrl ? { avatarUrl: item.avatarUrl } : {}),
          })
        }
        if (hits.size >= 25) break
      }
      if (hits.size >= 25) break
    }
  } catch {
    host.log('warn', '群成员搜索失败，仅返回已获取的联系人')
  }

  return [...hits.values()].slice(0, 25)
}
