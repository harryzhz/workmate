import { existsSync, readFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import {
  deepMergePatch,
  parseCsvList,
  parseIntOption,
  parseTriBool,
  pollAuthJob,
  readJsonPatchFromFlags,
  readTextOption,
  saveQrFromJob,
} from './cli-utils.mjs'

const BOT_HELP = `用法：workmate bot <子命令> [选项]

子命令：
  list                                    列出全部数字伙伴（含运行时/状态与配置）
  get <botId>                             查看单个数字伙伴完整脱敏配置
  auto-create --name <名> [选项]          通过飞书开放平台/扫码一键创建数字伙伴
  import --app-id <cli_xxx> [选项]        从飞书开放平台导入已有应用
  create --name <名> --app-id <cli_xxx>   使用手动凭证创建数字伙伴（支持 --secret-env / --secret-stdin）
  update <botId> [选项]                   读取并深度合并更新数字伙伴配置（支持 --patch-json / --patch-file / --dry-run）
  set-avatar <botId> --file <图片路径>    上传本地 PNG/JPG/WebP 头像并发布同步至飞书名片
  enable <botId> | disable <botId>        启用或停用数字伙伴（幂等）
  toggle <botId>                          切换数字伙伴启用状态
  reconnect <botId>                       重连数字伙伴飞书长连接
  sync-profile <botId>                    从飞书同步头像与名片简介
  sync-events <botId> [--callbacks-only]  检测并自动补齐长连接基线事件与卡片回调（card.action.trigger）
  sync-chats <botId>                      同步该伙伴已加入的飞书群聊
  dream <botId> [--wait] [--cancel] [--no-force] 触发/等待/取消 Auto-Dream 记忆整理
  delete <botId>                          删除数字伙伴（会话内调用需管理员审批确认）
`

const BOT_VIEW_ONLY_KEYS = [
  'hasSecret',
  'effectiveWorkspaceName',
  'configuredGroupCount',
  'activeMemoryCount',
  'status',
  'dreamState',
]

function stripBotViewFields(botRecord) {
  const out = { ...botRecord }
  for (const key of BOT_VIEW_ONLY_KEYS) {
    delete out[key]
  }
  return out
}

async function resolveBotSecret(flags, readPipedStdin) {
  if (flags['secret-stdin']) {
    const piped = (await readPipedStdin()).trim()
    if (!piped) throw new Error('--secret-stdin 未从标准输入读取到 App Secret')
    return piped
  }
  if (flags['secret-env']) {
    const envName = String(flags['secret-env']).trim()
    const value = String(process.env[envName] || '').trim()
    if (!value) throw new Error(`环境变量 ${envName} 未设置或为空`)
    return value
  }
  if (flags.secret !== undefined) {
    return String(flags.secret).trim()
  }
  return undefined
}

function buildBotPatchFromFlags(flags, secret) {
  const patch = {}
  const setIf = (key, val) => {
    if (val !== undefined) patch[key] = val
  }

  setIf('name', flags.name !== undefined ? String(flags.name).trim() : undefined)
  setIf('description', flags.desc !== undefined ? String(flags.desc) : undefined)
  setIf('larkAppId', flags['app-id'] !== undefined ? String(flags['app-id']).trim() : undefined)
  setIf('larkAppSecret', secret)
  setIf('defaultWorkingDir', flags.cwd !== undefined ? String(flags.cwd).trim() : undefined)
  setIf('workspaceName', flags.workspace !== undefined ? String(flags.workspace).trim() : undefined)
  setIf('enabled', parseTriBool(flags, 'enable', 'disable'))

  // Runtime
  setIf('agentPreset', flags.runtime !== undefined ? String(flags.runtime).trim() : undefined)
  setIf('runtimeProfileId', flags.profile !== undefined ? String(flags.profile).trim() : undefined)
  setIf('model', flags.model !== undefined ? String(flags.model).trim() : undefined)
  setIf('reasoningEffort', flags.effort !== undefined ? String(flags.effort).trim() : undefined)

  // Conversation & message
  setIf('groupReplyMode', flags['reply-mode'] !== undefined ? String(flags['reply-mode']).trim() : undefined)
  setIf('groupSessionMode', flags['session-mode'] !== undefined ? String(flags['session-mode']).trim() : undefined)
  setIf('mentionTriggerMode', flags['trigger-mode'] !== undefined ? String(flags['trigger-mode']).trim() : undefined)
  setIf('autoSteerRunningTurn', parseTriBool(flags, 'auto-steer', 'no-auto-steer'))
  setIf('groupAccessMode', flags['group-access'] !== undefined ? String(flags['group-access']).trim() : undefined)
  setIf('autoEnableNewGroup', parseTriBool(flags, 'auto-enable-new-group', 'no-auto-enable-new-group'))
  setIf('newGroupGreetingEnabled', parseTriBool(flags, 'greeting', 'no-greeting'))
  setIf(
    'newGroupGreetingMessage',
    readTextOption(flags, 'greeting-message', 'greeting-message-file'),
  )
  setIf('idleCloseMinutes', parseIntOption(flags['idle-close'], 'idle-close', { min: 0 }))
  setIf('receivedReactionEmoji', flags.reaction !== undefined ? String(flags.reaction).trim() : undefined)
  setIf('useInteractiveCard', parseTriBool(flags, 'card', 'no-card'))
  setIf('cotEnabled', parseTriBool(flags, 'cot', 'no-cot'))
  setIf('cotToolResultEnabled', parseTriBool(flags, 'cot-tool-result', 'no-cot-tool-result'))
  setIf('sendIntermediateMessages', parseTriBool(flags, 'intermediate', 'no-intermediate'))
  setIf('dshSessionLinkInCard', parseTriBool(flags, 'session-link', 'no-session-link'))
  setIf('sessionLinkGuestReadOnly', parseTriBool(flags, 'guest-readonly', 'no-guest-readonly'))
  setIf('replyFooterModel', parseTriBool(flags, 'footer-model', 'no-footer-model'))
  setIf('replyFooterTopicTitle', parseTriBool(flags, 'footer-topic-title', 'no-footer-topic-title'))
  setIf('topicStatusReaction', parseTriBool(flags, 'topic-status-reaction', 'no-topic-status-reaction'))
  setIf('topicBoardEnabled', parseTriBool(flags, 'topic-board', 'no-topic-board'))
  setIf('topicChatTabEnabled', parseTriBool(flags, 'topic-chat-tab', 'no-topic-chat-tab'))
  if (flags.signature !== undefined) {
    patch.signature = String(flags.signature)
    patch.replyFooterSignature = Boolean(String(flags.signature).trim())
    patch.replyFooterEnabled = true
  }

  // P2P & access control
  setIf('p2pEnabled', parseTriBool(flags, 'p2p', 'no-p2p'))
  setIf(
    'p2pSessionMode',
    flags['p2p-session-mode'] !== undefined ? String(flags['p2p-session-mode']).trim() : undefined,
  )
  if (flags['allowed-users'] !== undefined) {
    patch.allowedUsers = parseCsvList(flags['allowed-users'])
  }
  if (flags['admin-users'] !== undefined) {
    patch.adminUsers = parseCsvList(flags['admin-users'])
  }
  setIf('adminCliControlEnabled', parseTriBool(flags, 'admin-cli', 'no-admin-cli'))

  // Role
  const rolePatch = {}
  const roleOn = parseTriBool(flags, 'role-on', 'role-off')
  if (roleOn !== undefined) rolePatch.enabled = roleOn
  if (flags['role-name'] !== undefined) {
    rolePatch.name = String(flags['role-name'])
    if (rolePatch.enabled === undefined) rolePatch.enabled = true
  }
  const rolePrompt = readTextOption(flags, 'role-prompt', 'role-prompt-file')
  if (rolePrompt !== undefined) {
    rolePatch.systemPrompt = rolePrompt
    if (rolePatch.enabled === undefined) rolePatch.enabled = true
  }
  if (flags['role-preset'] !== undefined) {
    rolePatch.presetKey = String(flags['role-preset']).trim()
  }
  if (Object.keys(rolePatch).length > 0) patch.role = rolePatch

  // Triage / router
  const routerPatch = {}
  const triageOn = parseTriBool(flags, 'triage-on', 'triage-off')
  if (triageOn !== undefined) routerPatch.enabled = triageOn
  if (flags['triage-scope'] !== undefined) routerPatch.scope = String(flags['triage-scope']).trim()
  if (flags['triage-provider'] !== undefined) routerPatch.provider = String(flags['triage-provider']).trim()
  if (flags['triage-model'] !== undefined) routerPatch.model = String(flags['triage-model']).trim()
  const triagePrompt = readTextOption(flags, 'triage-prompt', 'triage-prompt-file')
  if (triagePrompt !== undefined) routerPatch.systemPrompt = triagePrompt
  if (Object.keys(routerPatch).length > 0) patch.router = routerPatch

  // Experimental: dreaming & proactive
  const expPatch = {}
  const dreamPatch = {}
  const dreamOn = parseTriBool(flags, 'dream-on', 'dream-off')
  if (dreamOn !== undefined) dreamPatch.enabled = dreamOn
  if (flags['dream-time'] !== undefined) dreamPatch.scheduleTime = String(flags['dream-time']).trim()
  if (flags['dream-model'] !== undefined) dreamPatch.model = String(flags['dream-model']).trim()
  if (flags['dream-effort'] !== undefined) dreamPatch.reasoningEffort = String(flags['dream-effort']).trim()
  if (Object.keys(dreamPatch).length > 0) expPatch.dreaming = dreamPatch

  const proactivePatch = {}
  const remOn = parseTriBool(flags, 'proactive-reminders', 'no-proactive-reminders')
  if (remOn !== undefined) proactivePatch.remindersEnabled = remOn
  const codeOn = parseTriBool(flags, 'proactive-auto-code', 'no-proactive-auto-code')
  if (codeOn !== undefined) proactivePatch.autoCodeEnabled = codeOn
  if (flags['branch-prefix'] !== undefined) {
    proactivePatch.branchPrefix = String(flags['branch-prefix']).trim()
  }
  if (Object.keys(proactivePatch).length > 0) expPatch.proactive = proactivePatch
  if (Object.keys(expPatch).length > 0) patch.experimental = expPatch

  return patch
}

async function applyBotUpdate({ endpoint, apiRequest, adminHeaders, botId, flagPatch, jsonPatch, dryRun }) {
  const fetched = await apiRequest(endpoint, 'GET', `/bots/${encodeURIComponent(botId)}`)
  const base = stripBotViewFields(fetched.bot)
  const merged = deepMergePatch(deepMergePatch(base, jsonPatch ?? {}), flagPatch)
  merged.id = botId
  if (dryRun) {
    return { ok: true, dryRun: true, botId, payload: merged }
  }
  return await apiRequest(
    endpoint,
    'PUT',
    `/bots/${encodeURIComponent(botId)}`,
    merged,
    adminHeaders(),
    { retryOnReload: false },
  )
}

export async function handleBotCommand({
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
    process.stdout.write(BOT_HELP)
    return
  }

  if (sub === 'list') {
    const data = await apiRequest(endpoint, 'GET', '/bots')
    printJson(data)
    return
  }

  if (sub === 'get') {
    const botId = String(positionals[2] || flags.bot || '').trim()
    if (!botId) throw new Error('用法：workmate bot get <botId>')
    printJson(await apiRequest(endpoint, 'GET', `/bots/${encodeURIComponent(botId)}`))
    return
  }

  if (sub === 'auto-create') {
    const name = String(flags.name || positionals[2] || '').trim()
    if (!name) {
      throw new Error(
        '用法：workmate bot auto-create --name <名称> [--id <id>] [--desc <简介>] [--cwd <目录>] [--runtime <id>] [--model <id>] [--wait] [--qr-out <qr.png>]',
      )
    }
    const mode = flags.mode ? String(flags.mode).trim() : 'open_platform'
    const body = {
      mode,
      name,
      ...(flags.id ? { id: String(flags.id).trim() } : {}),
      ...(flags.desc !== undefined ? { description: String(flags.desc).trim() } : {}),
      ...(flags.cwd ? { defaultWorkingDir: String(flags.cwd).trim() } : {}),
      ...(flags.workspace ? { workspaceName: String(flags.workspace).trim() } : {}),
      ...(flags.runtime ? { agentPreset: String(flags.runtime).trim() } : {}),
      ...(flags.profile ? { runtimeProfileId: String(flags.profile).trim() } : {}),
      ...(flags.model ? { model: String(flags.model).trim() } : {}),
      ...(flags.effort ? { reasoningEffort: String(flags.effort).trim() } : {}),
    }
    const started = await apiRequest(
      endpoint,
      'POST',
      '/bots/auto-create',
      body,
      adminHeaders(),
      { retryOnReload: false },
    )
    const job = started.job
    if (!flags.wait) {
      const qrPath = saveQrFromJob(job, flags['qr-out'])
      printJson({ ...started, ...(qrPath ? { qrPath } : {}) })
      return
    }
    const timeoutSec = parseIntOption(flags.timeout, 'timeout', { min: 5, max: 600 }) ?? 180
    const polled = await pollAuthJob({
      endpoint,
      apiRequest,
      adminHeaders,
      jobId: job.jobId,
      initialJob: job,
      qrOut: flags['qr-out'],
      timeoutSec,
    })
    const finalJob = polled.job
    if (polled.timedOut || finalJob?.status !== 'succeeded') {
      printJson({ ok: false, ...polled })
      process.exitCode = 1
      return
    }

    // Optional post-create config patch (role, reply/session/trigger modes, --patch-json, etc.)
    const jsonPatch = await readJsonPatchFromFlags(flags, readPipedStdin)
    const flagPatch = buildBotPatchFromFlags(flags, undefined)
    // Remove fields already sent to auto-create so we don't trigger a needless PUT when none remain.
    for (const k of [
      'name',
      'description',
      'defaultWorkingDir',
      'workspaceName',
      'agentPreset',
      'runtimeProfileId',
      'model',
      'reasoningEffort',
    ]) {
      delete flagPatch[k]
    }
    let bot
    if (
      finalJob.createdBotId &&
      (Object.keys(flagPatch).length > 0 || (jsonPatch && Object.keys(jsonPatch).length > 0))
    ) {
      const updated = await applyBotUpdate({
        endpoint,
        apiRequest,
        adminHeaders,
        botId: finalJob.createdBotId,
        flagPatch,
        jsonPatch,
        dryRun: false,
      })
      bot = updated.bot
    } else if (finalJob.createdBotId) {
      const fetched = await apiRequest(
        endpoint,
        'GET',
        `/bots/${encodeURIComponent(finalJob.createdBotId)}`,
      )
      bot = fetched.bot
    }
    printJson({
      ok: true,
      job: finalJob,
      ...(bot ? { bot } : {}),
      ...(polled.qrPath ? { qrPath: polled.qrPath } : {}),
    })
    return
  }

  if (sub === 'import') {
    const larkAppId = String(flags['app-id'] || positionals[2] || '').trim()
    if (!larkAppId) {
      throw new Error(
        '用法：workmate bot import --app-id <cli_xxx> [--id <id>] [--name <名>] [--cwd <目录>] [--sync-events]',
      )
    }
    const syncEvents = parseTriBool(flags, 'sync-events', 'no-sync-events')
    const body = {
      larkAppId,
      ...(flags.id ? { id: String(flags.id).trim() } : {}),
      ...(flags.name ? { name: String(flags.name).trim() } : {}),
      ...(flags.desc !== undefined ? { description: String(flags.desc).trim() } : {}),
      ...(flags.cwd ? { defaultWorkingDir: String(flags.cwd).trim() } : {}),
      ...(flags.workspace ? { workspaceName: String(flags.workspace).trim() } : {}),
      ...(flags.runtime ? { agentPreset: String(flags.runtime).trim() } : {}),
      ...(flags.profile ? { runtimeProfileId: String(flags.profile).trim() } : {}),
      ...(flags.model ? { model: String(flags.model).trim() } : {}),
      ...(flags.effort ? { reasoningEffort: String(flags.effort).trim() } : {}),
      ...(syncEvents !== undefined ? { syncBaselineEvents: syncEvents } : { syncBaselineEvents: true }),
    }
    const data = await apiRequest(
      endpoint,
      'POST',
      '/bots/import-existing',
      body,
      adminHeaders(),
      { retryOnReload: false },
    )
    printJson(data)
    return
  }

  if (sub === 'create') {
    const jsonPatch = (await readJsonPatchFromFlags(flags, readPipedStdin)) ?? {}
    const secret = await resolveBotSecret(flags, readPipedStdin)
    const flagPatch = buildBotPatchFromFlags(flags, secret)
    const payload = deepMergePatch(jsonPatch, flagPatch)
    if (flags.id) payload.id = String(flags.id).trim()
    if (!payload.defaultWorkingDir) payload.defaultWorkingDir = '~'
    if (!payload.name || !payload.larkAppId || !payload.larkAppSecret) {
      throw new Error(
        '用法：workmate bot create --name <名> --app-id <cli_xxx> (--secret <密钥> | --secret-env <变量> | --secret-stdin) [--cwd <目录>] [--patch-json <JSON>]',
      )
    }
    if (flags['dry-run']) {
      const redacted = { ...payload, larkAppSecret: '***' }
      printJson({ ok: true, dryRun: true, payload: redacted })
      return
    }
    const data = await apiRequest(endpoint, 'POST', '/bots', payload, adminHeaders(), {
      retryOnReload: false,
    })
    printJson(data)
    return
  }

  if (sub === 'update') {
    const botId = String(positionals[2] || flags.bot || '').trim()
    if (!botId) {
      throw new Error('用法：workmate bot update <botId> [--name ...] [--cwd ...] [--patch-json <JSON>] [--dry-run]')
    }
    const jsonPatch = await readJsonPatchFromFlags(flags, readPipedStdin)
    const secret = await resolveBotSecret(flags, readPipedStdin)
    const flagPatch = buildBotPatchFromFlags(flags, secret)
    if (Object.keys(flagPatch).length === 0 && (!jsonPatch || Object.keys(jsonPatch).length === 0)) {
      throw new Error('请至少提供一个要修改的选项或 --patch-json / --patch-file')
    }
    const result = await applyBotUpdate({
      endpoint,
      apiRequest,
      adminHeaders,
      botId,
      flagPatch,
      jsonPatch,
      dryRun: Boolean(flags['dry-run']),
    })
    printJson(result)
    return
  }

  if (sub === 'set-avatar' || sub === 'avatar') {
    const botId = String(positionals[2] || flags.bot || '').trim()
    const rawFile = Array.isArray(flags.file)
      ? flags.file[0]
      : flags.file ?? (Array.isArray(flags.image) ? flags.image[0] : flags.image) ?? positionals[3]
    const filePath = rawFile ? resolve(String(rawFile).trim()) : ''
    if (!botId || !filePath) {
      throw new Error('用法：workmate bot set-avatar <botId> --file <PNG/JPG/WebP路径>')
    }
    if (!existsSync(filePath)) {
      throw new Error(`头像图片不存在：${filePath}`)
    }
    const bytes = readFileSync(filePath)
    if (bytes.byteLength === 0) {
      throw new Error(`头像图片为空：${filePath}`)
    }
    if (bytes.byteLength > 5 * 1024 * 1024) {
      throw new Error('头像图片不能超过 5 MB')
    }
    printJson(
      await apiRequest(
        endpoint,
        'POST',
        `/bots/${encodeURIComponent(botId)}/avatar`,
        {
          dataBase64: bytes.toString('base64'),
          fileName: basename(filePath),
        },
        adminHeaders(),
        { retryOnReload: false },
      ),
    )
    return
  }

  if (sub === 'enable' || sub === 'disable') {
    const botId = String(positionals[2] || flags.bot || '').trim()
    if (!botId) throw new Error(`用法：workmate bot ${sub} <botId>`)
    const desired = sub === 'enable'
    const fetched = await apiRequest(endpoint, 'GET', `/bots/${encodeURIComponent(botId)}`)
    if (Boolean(fetched.bot?.enabled) === desired) {
      printJson({ ok: true, unchanged: true, bot: fetched.bot })
      return
    }
    const toggled = await apiRequest(
      endpoint,
      'POST',
      `/bots/${encodeURIComponent(botId)}/toggle`,
      undefined,
      adminHeaders(),
      { retryOnReload: false },
    )
    printJson(toggled)
    return
  }

  if (sub === 'sync-events') {
    const botId = String(positionals[2] || flags.bot || '').trim()
    if (!botId) throw new Error('用法：workmate bot sync-events <botId> [--callbacks-only]')
    const callbacksOnly = Boolean(flags['callbacks-only'])
    printJson(
      await apiRequest(
        endpoint,
        'POST',
        `/bots/${encodeURIComponent(botId)}/sync-events`,
        { ...(callbacksOnly ? { callbacksOnly: true } : {}) },
        adminHeaders(),
        { retryOnReload: false },
      ),
    )
    return
  }

  if (sub === 'toggle' || sub === 'reconnect' || sub === 'sync-profile' || sub === 'sync-chats') {
    const botId = String(positionals[2] || flags.bot || '').trim()
    if (!botId) throw new Error(`用法：workmate bot ${sub} <botId>`)
    printJson(
      await apiRequest(
        endpoint,
        'POST',
        `/bots/${encodeURIComponent(botId)}/${sub}`,
        undefined,
        adminHeaders(),
        { retryOnReload: false },
      ),
    )
    return
  }

  if (sub === 'dream') {
    const botId = String(positionals[2] || flags.bot || '').trim()
    if (!botId) {
      throw new Error(
        '用法：workmate bot dream <botId> [--wait] [--cancel] [--no-force] [--rule-reflection|--no-rule-reflection]',
      )
    }
    if (flags.cancel) {
      printJson(
        await apiRequest(
          endpoint,
          'POST',
          `/bots/${encodeURIComponent(botId)}/dream/cancel`,
          undefined,
          adminHeaders(),
          { retryOnReload: false },
        ),
      )
      return
    }
    const force = parseTriBool(flags, 'force', 'no-force')
    const includeRuleReflection = parseTriBool(flags, 'rule-reflection', 'no-rule-reflection')
    printJson(
      await apiRequest(
        endpoint,
        'POST',
        `/bots/${encodeURIComponent(botId)}/dream`,
        {
          force: force !== false,
          ...(flags.wait ? { wait: true } : {}),
          ...(includeRuleReflection !== undefined ? { includeRuleReflection } : {}),
        },
        adminHeaders(),
        { retryOnReload: false },
      ),
    )
    return
  }

  if (sub === 'delete') {
    const botId = String(positionals[2] || flags.bot || '').trim()
    if (!botId) throw new Error('用法：workmate bot delete <botId>')
    printJson(
      await apiRequest(
        endpoint,
        'DELETE',
        `/bots/${encodeURIComponent(botId)}`,
        undefined,
        adminHeaders(),
        { retryOnReload: false },
      ),
    )
    return
  }

  throw new Error(
    `未知 bot 子命令 "${sub}"，运行 \`workmate bot help\` 查看全部支持子命令`,
  )
}
