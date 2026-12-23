import { DEFAULT_COLLAB_MAX_HOPS } from '@workmate/channel-lark'
import {
  COLLAB_HOP_RANGE,
  deepMergePatch,
  parseCsvList,
  parseIntOption,
  parseTriBool,
  readJsonPatchFromFlags,
  readTextOption,
  toArray,
} from './cli-utils.mjs'

const GROUP_HELP = `用法：workmate group <子命令> [选项]

子命令：
  list [--bot <botId>]                              列出群聊配置与生效状态
  get <botId> <chatId>                              查看指定群聊完整配置
  sync [botId]                                      同步已加入的飞书群聊（省略 botId 同步全部）
  update <botId> <chatId> [选项]                    读取并深度合并更新群配置（支持 --patch-json / --patch-file / --dry-run）
  verify-tab <botId> <chatId> [--confirm-absent <确认码> | --confirm-deleted <确认码>]  核对群标签页是否未创建或已删除
  reset <botId> <chatId>                            重置/删除群独立配置（别名：delete）
  collab candidates <botId> <chatId>                查看群内可加入多智能体协作白名单的伙伴（标注本机/跨机）

常用 update 选项：
  --enable | --disable                              启用或停用群响应
  --cwd <目录>  --workspace <名称>                  绑定独立工作目录与工作区名
  --runtime-mode inherit|override                   运行时继承或覆盖（--runtime / --profile / --model / --effort）
  --reply-mode inherit|new-topic|reply|chat         回复方式
  --session-mode inherit|thread|per_message|chat    会话策略
  --trigger-mode inherit|mention_and_active_thread|mention_only  触发方式
  --idle-close <分钟|inherit>                       空闲归档时长
  --topic-board inherit|on|off                      群顶动态任务看板开关
  --topic-chat-tab inherit|on|off                   群顶栏任务标签页开关
  --role-mode inherit|append|override               角色模式（--role-name / --role-prompt / --role-prompt-file）
  --listener-on | --listener-off                    主动监听总开关（--listener-scope / --listener-mention-filter / --listener-sender-types / --listener-prompt / --listener-prompt-file 等）
  --collab-on | --collab-off                        多智能体协作开关（默认开启；--auto-local-peers / --no-auto-local-peers / --collab-peer <openId|botId|名称[::分工]> / --collab-coordinator / --sync-local-peers）
  --collab-max-hops <${COLLAB_HOP_RANGE.min}-${COLLAB_HOP_RANGE.max}>                          普通群连续协作上限（默认 ${DEFAULT_COLLAB_MAX_HOPS} 轮）
  --patch-json <JSON> | --patch-file <路径>         深度合并任意嵌套配置（分流/难度分档/成员覆写等）
`

function buildGroupPatchFromFlags(flags) {
  const patch = {}
  const setIf = (key, val) => {
    if (val !== undefined) patch[key] = val
  }

  setIf('enabled', parseTriBool(flags, 'enable', 'disable'))
  setIf('chatName', flags.name !== undefined ? String(flags.name).trim() : undefined)
  setIf('description', flags.desc !== undefined ? String(flags.desc) : undefined)
  setIf('workingDir', flags.cwd !== undefined ? String(flags.cwd).trim() : undefined)
  setIf('workspaceName', flags.workspace !== undefined ? String(flags.workspace).trim() : undefined)

  // Runtime override
  const runtimeMode = flags['runtime-mode'] !== undefined ? String(flags['runtime-mode']).trim() : undefined
  setIf('runtimeMode', runtimeMode)
  if (flags.runtime !== undefined) {
    patch.agentPreset = String(flags.runtime).trim()
    if (!patch.runtimeMode) patch.runtimeMode = 'override'
  }
  if (flags.profile !== undefined) {
    patch.runtimeProfileId = String(flags.profile).trim()
    if (!patch.runtimeMode) patch.runtimeMode = 'override'
  }
  if (flags.model !== undefined) {
    patch.model = String(flags.model).trim()
    if (!patch.runtimeMode) patch.runtimeMode = 'override'
  }
  if (flags.effort !== undefined) {
    patch.reasoningEffort = String(flags.effort).trim()
    if (!patch.runtimeMode) patch.runtimeMode = 'override'
  }

  // Conversation & message
  setIf('replyMode', flags['reply-mode'] !== undefined ? String(flags['reply-mode']).trim() : undefined)
  setIf('sessionMode', flags['session-mode'] !== undefined ? String(flags['session-mode']).trim() : undefined)
  setIf('mentionTriggerMode', flags['trigger-mode'] !== undefined ? String(flags['trigger-mode']).trim() : undefined)
  setIf(
    'autoSteerRunningTurn',
    flags['auto-steer-mode'] !== undefined ? String(flags['auto-steer-mode']).trim() : undefined,
  )
  if (flags['idle-close'] !== undefined) {
    const rawIdle = String(flags['idle-close']).trim().toLowerCase()
    patch.idleCloseMinutes =
      rawIdle === 'inherit' || rawIdle === 'null'
        ? null
        : parseIntOption(rawIdle, 'idle-close', { min: 0 })
  }
  setIf('receivedReactionEmoji', flags.reaction !== undefined ? String(flags.reaction).trim() : undefined)
  setIf('replyFormat', flags['reply-format'] !== undefined ? String(flags['reply-format']).trim() : undefined)
  setIf('cotEnabled', flags['cot-mode'] !== undefined ? String(flags['cot-mode']).trim() : undefined)
  setIf(
    'cotToolResultEnabled',
    flags['cot-tool-result-mode'] !== undefined ? String(flags['cot-tool-result-mode']).trim() : undefined,
  )
  setIf(
    'intermediateMessages',
    flags['intermediate-mode'] !== undefined ? String(flags['intermediate-mode']).trim() : undefined,
  )
  setIf(
    'dshSessionLinkInCard',
    flags['session-link-mode'] !== undefined ? String(flags['session-link-mode']).trim() : undefined,
  )
  setIf(
    'sessionLinkGuestReadOnly',
    flags['guest-readonly-mode'] !== undefined ? String(flags['guest-readonly-mode']).trim() : undefined,
  )
  setIf(
    'replyFooterModel',
    flags['footer-model-mode'] !== undefined ? String(flags['footer-model-mode']).trim() : undefined,
  )
  setIf(
    'replyFooterTopicTitle',
    flags['footer-topic-title-mode'] !== undefined
      ? String(flags['footer-topic-title-mode']).trim()
      : undefined,
  )
  setIf(
    'topicStatusReaction',
    flags['topic-status-reaction-mode'] !== undefined
      ? String(flags['topic-status-reaction-mode']).trim()
      : undefined,
  )
  const rawTopicBoard = flags['topic-board'] ?? flags['topic-board-mode']
  if (rawTopicBoard !== undefined && rawTopicBoard !== true) {
    setIf('topicBoardEnabled', String(rawTopicBoard).trim())
  }
  const rawTopicChatTab = flags['topic-chat-tab'] ?? flags['topic-chat-tab-mode']
  if (rawTopicChatTab !== undefined && rawTopicChatTab !== true) {
    setIf('topicChatTabEnabled', String(rawTopicChatTab).trim())
  }
  setIf(
    'signatureMode',
    flags['signature-mode'] !== undefined ? String(flags['signature-mode']).trim() : undefined,
  )
  setIf('signature', flags.signature !== undefined ? String(flags.signature) : undefined)

  // Group router / triage
  const routerPatch = {}
  if (flags['triage-mode'] !== undefined) routerPatch.mode = String(flags['triage-mode']).trim()
  if (flags['triage-scope'] !== undefined) routerPatch.scope = String(flags['triage-scope']).trim()
  if (flags['triage-provider'] !== undefined) routerPatch.provider = String(flags['triage-provider']).trim()
  if (flags['triage-model'] !== undefined) routerPatch.model = String(flags['triage-model']).trim()
  const triagePrompt = readTextOption(flags, 'triage-prompt', 'triage-prompt-file')
  if (triagePrompt !== undefined) routerPatch.systemPrompt = triagePrompt
  if (Object.keys(routerPatch).length > 0) patch.router = routerPatch

  // Group role
  const rolePatch = {}
  if (flags['role-mode'] !== undefined) rolePatch.mode = String(flags['role-mode']).trim()
  if (flags['role-name'] !== undefined) rolePatch.name = String(flags['role-name'])
  const rolePrompt = readTextOption(flags, 'role-prompt', 'role-prompt-file')
  if (rolePrompt !== undefined) rolePatch.systemPrompt = rolePrompt
  if (flags['role-preset'] !== undefined) rolePatch.presetKey = String(flags['role-preset']).trim()
  if (Object.keys(rolePatch).length > 0) {
    if (!rolePatch.mode && (rolePatch.name !== undefined || rolePatch.systemPrompt !== undefined)) {
      rolePatch.mode = 'override'
    }
    patch.role = rolePatch
  }

  // Group listener
  const listenerPatch = {}
  const listenerOn = parseTriBool(flags, 'listener-on', 'listener-off')
  if (listenerOn !== undefined) listenerPatch.enabled = listenerOn
  if (flags['listener-template'] !== undefined) listenerPatch.templateKey = String(flags['listener-template']).trim()
  if (flags['listener-name'] !== undefined) listenerPatch.name = String(flags['listener-name'])
  const listenerPrompt = readTextOption(flags, 'listener-prompt', 'listener-prompt-file')
  if (listenerPrompt !== undefined) listenerPatch.prompt = listenerPrompt
  if (flags['listener-scope'] !== undefined) listenerPatch.scope = String(flags['listener-scope']).trim()
  if (flags['listener-mention-filter'] !== undefined) {
    listenerPatch.mentionFilter = String(flags['listener-mention-filter']).trim()
  }
  if (flags['listener-sender-types'] !== undefined) {
    listenerPatch.senderTypes = parseCsvList(flags['listener-sender-types'])
  }
  if (flags['listener-msg-types'] !== undefined) {
    listenerPatch.msgTypes = parseCsvList(flags['listener-msg-types'])
  }
  if (flags['listener-reply-mode'] !== undefined) {
    listenerPatch.replyMode = String(flags['listener-reply-mode']).trim()
  }
  if (flags['listener-session-mode'] !== undefined) {
    listenerPatch.sessionMode = String(flags['listener-session-mode']).trim()
  }
  const silentEmpty = parseTriBool(flags, 'listener-silent-empty', 'no-listener-silent-empty')
  if (silentEmpty !== undefined) listenerPatch.allowSilentEmptyReply = silentEmpty
  const autoClose = parseTriBool(flags, 'listener-auto-close', 'no-listener-auto-close')
  if (autoClose !== undefined) listenerPatch.autoCloseAfterCompletion = autoClose
  const debounce = parseIntOption(flags['listener-debounce'], 'listener-debounce', { min: 0, max: 30 })
  if (debounce !== undefined) listenerPatch.debounceSeconds = debounce
  if (flags['listener-include-keywords'] !== undefined) {
    listenerPatch.includeKeywords = parseCsvList(flags['listener-include-keywords'])
  }
  if (flags['listener-exclude-keywords'] !== undefined) {
    listenerPatch.excludeKeywords = parseCsvList(flags['listener-exclude-keywords'])
  }
  if (Object.keys(listenerPatch).length > 0) patch.listener = listenerPatch

  // Multi-agent collab (scalar options; peer entries resolved below)
  const collabPatch = {}
  const collabOn = parseTriBool(flags, 'collab-on', 'collab-off')
  if (collabOn !== undefined) collabPatch.enabled = collabOn
  const autoLocalPeers = parseTriBool(flags, 'auto-local-peers', 'no-auto-local-peers')
  if (autoLocalPeers !== undefined) collabPatch.autoLocalPeers = autoLocalPeers
  const maxHops = parseIntOption(flags['collab-max-hops'], 'collab-max-hops', COLLAB_HOP_RANGE)
  if (maxHops !== undefined) collabPatch.maxHops = maxHops
  const waitSec = parseIntOption(flags['collab-wait-sec'], 'collab-wait-sec', { min: 3, max: 20 })
  if (waitSec !== undefined) collabPatch.multiMentionWaitSec = waitSec
  if (Object.keys(collabPatch).length > 0) patch.collab = collabPatch

  return patch
}

function matchCollabCandidate(candidates, ref) {
  const norm = ref.trim().toLowerCase()
  return candidates.find(
    (c) =>
      c.openId?.toLowerCase() === norm ||
      c.localBotId?.toLowerCase() === norm ||
      c.botId?.toLowerCase() === norm ||
      c.larkAppId?.toLowerCase() === norm ||
      c.name?.trim().toLowerCase() === norm,
  )
}

async function resolveCollabPeersAndCoordinator({
  endpoint,
  apiRequest,
  adminHeaders,
  botId,
  chatId,
  flags,
}) {
  const rawPeers = toArray(flags['collab-peer'])
  const rawCoord = flags['collab-coordinator'] !== undefined ? String(flags['collab-coordinator']).trim() : undefined
  if (rawPeers.length === 0 && rawCoord === undefined) return {}

  const candRes = await apiRequest(
    endpoint,
    'GET',
    `/groups/${encodeURIComponent(botId)}/${encodeURIComponent(chatId)}/collab/candidates`,
    undefined,
    adminHeaders(),
  )
  const candidates = Array.isArray(candRes.candidates) ? candRes.candidates : []

  const result = {}
  if (rawPeers.length > 0) {
    const peers = []
    const seen = new Set()
    for (const raw of rawPeers) {
      const str = String(raw).trim()
      if (!str) continue
      const sep = str.indexOf('::')
      const ref = (sep >= 0 ? str.slice(0, sep) : str).trim()
      const roleOverride = sep >= 0 ? str.slice(sep + 2).trim() : undefined
      const matched = matchCollabCandidate(candidates, ref)
      const openId = matched?.openId || (ref.startsWith('ou_') ? ref : '')
      if (!openId) {
        throw new Error(
          `未在群内找到协作伙伴 "${ref}"，请确认该智能体已加入本群（可运行 \`workmate group collab candidates ${botId} ${chatId}\` 查看）`,
        )
      }
      if (seen.has(openId)) continue
      seen.add(openId)
      peers.push({
        openId,
        name: matched?.name || openId,
        ...(matched?.larkAppId ? { larkAppId: matched.larkAppId } : {}),
        ...(matched?.localBotId ? { localBotId: matched.localBotId } : {}),
        roleSummary: roleOverride ?? matched?.defaultRoleSummary ?? '',
        allowHandoff: true,
        allowAsk: true,
      })
    }
    result.peers = peers
  }

  if (rawCoord !== undefined) {
    if (!rawCoord || rawCoord === 'none' || rawCoord === 'first') {
      result.coordinatorOpenId = undefined
    } else if (rawCoord === 'self' || rawCoord === botId) {
      const selfBot = await apiRequest(endpoint, 'GET', `/bots/${encodeURIComponent(botId)}`)
      const selfOpenId = selfBot.bot?.status?.botOpenId?.trim()
      if (!selfOpenId) {
        throw new Error(`无法获取当前智能体 "${botId}" 的 botOpenId，请确认其已连接飞书`)
      }
      result.coordinatorOpenId = selfOpenId
    } else {
      const matched = matchCollabCandidate(candidates, rawCoord)
      const openId = matched?.openId || (rawCoord.startsWith('ou_') ? rawCoord : '')
      if (!openId) {
        throw new Error(`未找到默认主控伙伴 "${rawCoord}"，请传 self、本群伙伴名/botId 或 ou_xxx`)
      }
      result.coordinatorOpenId = openId
    }
  }

  return result
}

export async function handleGroupCommand({
  endpoint,
  positionals,
  flags,
  apiRequest,
  adminHeaders,
  printJson,
  readPipedStdin,
}) {
  const sub = positionals[1] || 'list'

  if (sub === 'help' || flags.help) {
    process.stdout.write(GROUP_HELP)
    return
  }

  if (sub === 'list') {
    const q = flags.bot ? `?botId=${encodeURIComponent(String(flags.bot).trim())}` : ''
    printJson(await apiRequest(endpoint, 'GET', `/groups${q}`))
    return
  }

  if (sub === 'get') {
    const botId = String(positionals[2] || flags.bot || '').trim()
    const chatId = String(positionals[3] || flags.chat || '').trim()
    if (!botId || !chatId) throw new Error('用法：workmate group get <botId> <chatId>')
    printJson(
      await apiRequest(
        endpoint,
        'GET',
        `/groups/${encodeURIComponent(botId)}/${encodeURIComponent(chatId)}`,
      ),
    )
    return
  }

  if (sub === 'sync') {
    const botId = String(positionals[2] || flags.bot || '').trim()
    if (botId) {
      printJson(
        await apiRequest(
          endpoint,
          'POST',
          `/bots/${encodeURIComponent(botId)}/sync-chats`,
          undefined,
          adminHeaders(),
          { retryOnReload: false },
        ),
      )
      return
    }
    printJson(
      await apiRequest(endpoint, 'POST', '/sync-chats', undefined, adminHeaders(), {
        retryOnReload: false,
      }),
    )
    return
  }

  if (sub === 'collab') {
    const collabSub = positionals[2] || 'candidates'
    const botId = String(positionals[3] || flags.bot || '').trim()
    const chatId = String(positionals[4] || flags.chat || '').trim()
    if (collabSub !== 'candidates' || !botId || !chatId) {
      throw new Error('用法：workmate group collab candidates <botId> <chatId>')
    }
    printJson(
      await apiRequest(
        endpoint,
        'GET',
        `/groups/${encodeURIComponent(botId)}/${encodeURIComponent(chatId)}/collab/candidates`,
        undefined,
        adminHeaders(),
      ),
    )
    return
  }

  if (sub === 'verify-tab') {
    const botId = String(positionals[2] || flags.bot || '').trim()
    const chatId = String(positionals[3] || flags.chat || '').trim()
    const absent = flags['confirm-absent']
    const deleted = flags['confirm-deleted']
    const code = absent !== undefined ? absent : deleted
    if (!botId || !chatId || (absent !== undefined && deleted !== undefined) ||
        (code !== undefined && (typeof code !== 'string' || !code.trim()))) {
      throw new Error('用法：workmate group verify-tab <botId> <chatId> [--confirm-absent <确认码> | --confirm-deleted <确认码>]')
    }
    printJson(await apiRequest(
      endpoint, 'POST', `/groups/${encodeURIComponent(botId)}/${encodeURIComponent(chatId)}/topic-tab/verify`,
      { confirmAbsent: absent?.trim(), confirmDeleted: deleted?.trim() }, adminHeaders(), { retryOnReload: false },
    ))
    return
  }

  if (sub === 'reset' || sub === 'delete') {
    const botId = String(positionals[2] || flags.bot || '').trim()
    const chatId = String(positionals[3] || flags.chat || '').trim()
    if (!botId || !chatId) throw new Error(`用法：workmate group ${sub} <botId> <chatId>`)
    printJson(
      await apiRequest(
        endpoint,
        'DELETE',
        `/groups/${encodeURIComponent(botId)}/${encodeURIComponent(chatId)}`,
        undefined,
        adminHeaders(),
        { retryOnReload: false },
      ),
    )
    return
  }

  if (sub === 'update') {
    const botId = String(positionals[2] || flags.bot || '').trim()
    const chatId = String(positionals[3] || flags.chat || '').trim()
    if (!botId || !chatId) {
      throw new Error('用法：workmate group update <botId> <chatId> [选项] [--patch-json <JSON>] [--dry-run]')
    }

    let baseConfig = { botId, chatId }
    try {
      const existing = await apiRequest(
        endpoint,
        'GET',
        `/groups/${encodeURIComponent(botId)}/${encodeURIComponent(chatId)}`,
      )
      if (existing?.group?.config) {
        baseConfig = existing.group.config
      }
    } catch {
      // Group may not have been discovered or configured yet; start from minimal identity scaffold.
    }

    const jsonPatch = await readJsonPatchFromFlags(flags, readPipedStdin)
    const flagPatch = buildGroupPatchFromFlags(flags)
    const collabResolved = await resolveCollabPeersAndCoordinator({
      endpoint,
      apiRequest,
      adminHeaders,
      botId,
      chatId,
      flags,
    })
    if (Object.keys(collabResolved).length > 0) {
      const explicitAutoLocal =
        flagPatch.collab?.autoLocalPeers !== undefined ||
        jsonPatch?.collab?.autoLocalPeers !== undefined
      flagPatch.collab = {
        ...(flagPatch.collab || {}),
        ...collabResolved,
        // Passing explicit `--collab-peer` preserves legacy manual-only whitelist semantics
        // unless `--auto-local-peers` (or `--patch-json` autoLocalPeers) was explicitly specified.
        ...(Array.isArray(collabResolved.peers) && !explicitAutoLocal
          ? { autoLocalPeers: false }
          : {}),
      }
      if (Array.isArray(collabResolved.peers) && Array.isArray(baseConfig.collab?.excludedLocalBotIds)) {
        const addedLocalIds = new Set(
          collabResolved.peers.map((p) => p.localBotId?.trim() || '').filter(Boolean),
        )
        if (addedLocalIds.size > 0) {
          flagPatch.collab.excludedLocalBotIds = baseConfig.collab.excludedLocalBotIds.filter(
            (id) => !addedLocalIds.has(String(id).trim()),
          )
        }
      }
    }

    const syncLocalPeers = parseTriBool(flags, 'sync-local-peers', 'no-sync-local-peers')
    if (
      Object.keys(flagPatch).length === 0 &&
      (!jsonPatch || Object.keys(jsonPatch).length === 0) &&
      syncLocalPeers === undefined
    ) {
      throw new Error('请至少提供一个要修改的选项或 --patch-json / --patch-file')
    }

    const merged = deepMergePatch(deepMergePatch(baseConfig, jsonPatch ?? {}), flagPatch)
    merged.botId = botId
    merged.chatId = chatId
    if (syncLocalPeers === true) {
      merged.syncLocalPeers = true
    }

    if (flags['dry-run']) {
      printJson({ ok: true, dryRun: true, botId, chatId, payload: merged })
      return
    }

    const saved = await apiRequest(
      endpoint,
      'PUT',
      `/groups/${encodeURIComponent(botId)}/${encodeURIComponent(chatId)}`,
      merged,
      adminHeaders(),
      { retryOnReload: false },
    )
    printJson(saved)
    return
  }

  throw new Error(
    `未知 group 子命令 "${sub}"，运行 \`workmate group help\` 查看全部支持子命令`,
  )
}
