import { DEFAULT_TEAM_MAX_HOPS } from '@workmate/channel-lark'
import {
  COLLAB_HOP_RANGE,
  deepMergePatch,
  parseIntOption,
  parseTriBool,
  readJsonPatchFromFlags,
  readTextOption,
  toArray,
} from './cli-utils.mjs'

const TEAM_HELP = `用法：workmate team <子命令> [选项]

子命令：
  list                                              列出全部持久化协作小队及群绑定
  get <teamId>                                      查看指定协作小队详情与已绑定群列表
  create --name "<名称>" [选项]                     创建持久化协作小队（复用已有数字伙伴）
  update <teamId> [选项]                            读取并深度合并更新协作小队配置
  delete <teamId>                                   解散协作小队并解除其全部群绑定（破坏性操作）
  bind <teamId> <chatId> [选项]                     将协作小队绑定到飞书群（单群至多 1 队）
  unbind <teamId> <chatId>                          解除指定群的小队绑定（保留单群原配置）
  adopt-group <botId> <chatId> [--name "<名称>"]    将群内手动多体协作一键转存为持久化小队
  preview <teamId> <chatId> [--member <id|botId>]   预览指定成员在本群的最终生效配置与 <role> 分层

create / update 常用选项：
  --name "<名称>"                                   小队名称
  --desc "<简介>"                                   小队简介
  --cwd <目录>  --workspace <名称>                  小队默认工作目录与工作区名
  --shared-prompt "<章程>" | --shared-prompt-file <路径>  小队公共协作章程
  --coordinator <memberId>                          默认主控成员 ID
  --max-hops <${COLLAB_HOP_RANGE.min}-${COLLAB_HOP_RANGE.max}>                                 默认连续协作上限（新建默认 ${DEFAULT_TEAM_MAX_HOPS} 轮）
  --wait-sec <3-20>                                 跨机多 @ 等待秒数
  --member <botId[:角色名[:分工简述]]>              添加成员（可重复传参）
  --patch-json <JSON> | --patch-file <路径>         深度合并任意完整小队配置
  --dry-run                                         仅预览合并结果不落盘

bind 常用选项：
  --enable | --disable                              启用或暂停本群小队协作
  --cwd <目录>  --workspace <名称>                  本群共享工作目录与工作区名
  --shared-prompt "<约定>" | --shared-prompt-file <路径>  本群公共约定与项目规范
  --coordinator <memberId>                          本群主控成员 ID（留空继承小队默认）
  --max-hops <0|${COLLAB_HOP_RANGE.min}-${COLLAB_HOP_RANGE.max}>                               本群连续协作上限（0 / inherit 恢复继承）
  --wait-sec <0|3-20>                               本群跨机等待秒数（0 继承小队默认）
  --reply-mode inherit|new-topic|reply|chat         本群回复方式覆盖
  --session-mode inherit|thread|per_message|chat    本群会话策略覆盖
  --force-replace                                   若该群已绑其他小队，强制替换为当前小队
  --patch-json <JSON> | --patch-file <路径>         深度合并任意成员微调与外部伙伴配置
  --dry-run                                         仅预览合并结果不落盘
`

function parseMemberFlagEntries(raw) {
  const entries = toArray(raw)
  if (entries.length === 0) return undefined
  return entries
    .map((item) => {
      const text = String(item).trim()
      if (!text) return null
      const parts = text.split(':')
      const botId = parts[0]?.trim() || ''
      if (!botId) return null
      const roleName = parts[1]?.trim() || undefined
      const roleSummary = parts.slice(2).join(':').trim() || undefined
      return {
        botId,
        ...(roleName ? { roleName } : {}),
        ...(roleSummary ? { roleSummary } : {}),
      }
    })
    .filter(Boolean)
}

function buildTeamPatchFromFlags(flags) {
  const patch = {}
  if (flags.name !== undefined) patch.name = String(flags.name).trim()
  if (flags.desc !== undefined) patch.description = String(flags.desc)
  if (flags.cwd !== undefined) patch.defaultWorkingDir = String(flags.cwd).trim()
  if (flags.workspace !== undefined) patch.defaultWorkspaceName = String(flags.workspace).trim()
  const sharedPrompt = readTextOption(flags, 'shared-prompt', 'shared-prompt-file')
  if (sharedPrompt !== undefined) patch.sharedPrompt = sharedPrompt
  if (flags.coordinator !== undefined) patch.coordinatorMemberId = String(flags.coordinator).trim()
  const maxHops = parseIntOption(flags['max-hops'], 'max-hops', COLLAB_HOP_RANGE)
  if (maxHops !== undefined) patch.maxHops = maxHops
  const waitSec = parseIntOption(flags['wait-sec'], 'wait-sec', { min: 3, max: 20 })
  if (waitSec !== undefined) patch.multiMentionWaitSec = waitSec
  const members = parseMemberFlagEntries(flags.member)
  if (members && members.length > 0) patch.members = members
  return patch
}

function buildBindingPatchFromFlags(flags) {
  const patch = {}
  const enabled = parseTriBool(flags, 'enable', 'disable')
  if (enabled !== undefined) patch.enabled = enabled
  if (flags.cwd !== undefined) patch.workingDir = String(flags.cwd).trim()
  if (flags.workspace !== undefined) patch.workspaceName = String(flags.workspace).trim()
  const sharedPrompt = readTextOption(flags, 'shared-prompt', 'shared-prompt-file')
  if (sharedPrompt !== undefined) patch.sharedPrompt = sharedPrompt
  if (flags.coordinator !== undefined) patch.coordinatorMemberId = String(flags.coordinator).trim()
  if (flags['max-hops'] !== undefined) {
    const raw = String(flags['max-hops']).trim().toLowerCase()
    patch.maxHops =
      raw === '0' || raw === 'inherit' || raw === 'null'
        ? null
        : parseIntOption(raw, 'max-hops', COLLAB_HOP_RANGE)
  }
  if (flags['wait-sec'] !== undefined) {
    const raw = String(flags['wait-sec']).trim().toLowerCase()
    patch.multiMentionWaitSec =
      raw === '0' || raw === 'inherit' || raw === 'null'
        ? null
        : parseIntOption(raw, 'wait-sec', { min: 3, max: 20 })
  }
  if (flags['reply-mode'] !== undefined) {
    patch.replyModeOverride = String(flags['reply-mode']).trim()
  }
  if (flags['session-mode'] !== undefined) {
    patch.sessionModeOverride = String(flags['session-mode']).trim()
  }
  return patch
}

export async function handleTeamCommand({
  endpoint,
  positionals,
  flags,
  apiRequest,
  adminHeaders,
  printJson,
  readPipedStdin,
}) {
  const sub = positionals[1] ?? 'list'
  if (sub === 'help' || flags.help) {
    process.stdout.write(TEAM_HELP)
    return
  }

  if (sub === 'list') {
    const res = await apiRequest(endpoint, 'GET', '/collab-teams')
    printJson(res)
    return
  }

  if (sub === 'get') {
    const teamId = String(positionals[2] ?? flags.id ?? '').trim()
    if (!teamId) throw new Error('用法：workmate team get <teamId>')
    const res = await apiRequest(endpoint, 'GET', `/collab-teams/${encodeURIComponent(teamId)}`)
    printJson(res)
    return
  }

  if (sub === 'create') {
    const jsonPatch = await readJsonPatchFromFlags(flags, readPipedStdin)
    const flagPatch = buildTeamPatchFromFlags(flags)
    const payload = deepMergePatch(jsonPatch ?? {}, flagPatch)
    if (payload.maxHops === undefined) payload.maxHops = DEFAULT_TEAM_MAX_HOPS
    if (!payload.name) {
      throw new Error('用法：workmate team create --name "<小队名称>" [--member <botId> ...] [--patch-json \'...\']')
    }
    if (flags['dry-run']) {
      printJson({ ok: true, dryRun: true, payload })
      return
    }
    const res = await apiRequest(endpoint, 'POST', '/collab-teams', payload, adminHeaders())
    printJson(res)
    return
  }

  if (sub === 'update') {
    const teamId = String(positionals[2] ?? flags.id ?? '').trim()
    if (!teamId) throw new Error('用法：workmate team update <teamId> [选项]')
    const existingRes = await apiRequest(
      endpoint,
      'GET',
      `/collab-teams/${encodeURIComponent(teamId)}`,
    )
    const jsonPatch = await readJsonPatchFromFlags(flags, readPipedStdin)
    const flagPatch = buildTeamPatchFromFlags(flags)
    const merged = deepMergePatch(deepMergePatch(existingRes.team ?? {}, jsonPatch ?? {}), flagPatch)
    if (flags['dry-run']) {
      printJson({ ok: true, dryRun: true, teamId, payload: merged })
      return
    }
    const res = await apiRequest(
      endpoint,
      'PUT',
      `/collab-teams/${encodeURIComponent(teamId)}`,
      merged,
      adminHeaders(),
    )
    printJson(res)
    return
  }

  if (sub === 'delete') {
    const teamId = String(positionals[2] ?? flags.id ?? '').trim()
    if (!teamId) throw new Error('用法：workmate team delete <teamId>')
    const res = await apiRequest(
      endpoint,
      'DELETE',
      `/collab-teams/${encodeURIComponent(teamId)}`,
      undefined,
      adminHeaders(),
    )
    printJson(res)
    return
  }

  if (sub === 'bind') {
    const teamId = String(positionals[2] ?? flags.team ?? '').trim()
    const chatId = String(positionals[3] ?? flags.chat ?? '').trim()
    if (!teamId || !chatId) {
      throw new Error('用法：workmate team bind <teamId> <chatId> [选项]')
    }
    const jsonPatch = await readJsonPatchFromFlags(flags, readPipedStdin)
    const flagPatch = buildBindingPatchFromFlags(flags)
    const payload = deepMergePatch(jsonPatch ?? {}, flagPatch)
    if (flags['force-replace']) payload.forceReplace = true
    if (flags['dry-run']) {
      printJson({ ok: true, dryRun: true, teamId, chatId, payload })
      return
    }
    const res = await apiRequest(
      endpoint,
      'PUT',
      `/collab-teams/${encodeURIComponent(teamId)}/bindings/${encodeURIComponent(chatId)}`,
      payload,
      adminHeaders(),
    )
    printJson(res)
    return
  }

  if (sub === 'unbind') {
    const teamId = String(positionals[2] ?? flags.team ?? '').trim()
    const chatId = String(positionals[3] ?? flags.chat ?? '').trim()
    if (!teamId || !chatId) {
      throw new Error('用法：workmate team unbind <teamId> <chatId>')
    }
    const res = await apiRequest(
      endpoint,
      'DELETE',
      `/collab-teams/${encodeURIComponent(teamId)}/bindings/${encodeURIComponent(chatId)}`,
      undefined,
      adminHeaders(),
    )
    printJson(res)
    return
  }

  if (sub === 'adopt-group') {
    const botId = String(positionals[2] ?? flags.bot ?? '').trim()
    const chatId = String(positionals[3] ?? flags.chat ?? '').trim()
    if (!botId || !chatId) {
      throw new Error('用法：workmate team adopt-group <botId> <chatId> [--name "<名称>"]')
    }
    const teamName = flags.name !== undefined ? String(flags.name).trim() : undefined
    const res = await apiRequest(
      endpoint,
      'POST',
      '/collab-teams/adopt-group',
      {
        botId,
        chatId,
        ...(teamName ? { teamName } : {}),
      },
      adminHeaders(),
    )
    printJson(res)
    return
  }

  if (sub === 'preview') {
    const teamId = String(positionals[2] ?? flags.team ?? '').trim()
    const chatId = String(positionals[3] ?? flags.chat ?? '').trim()
    if (!teamId || !chatId) {
      throw new Error('用法：workmate team preview <teamId> <chatId> [--member <memberId|botId>]')
    }
    const memberRef = Array.isArray(flags.member)
      ? String(flags.member[0] ?? '').trim()
      : flags.member !== undefined
        ? String(flags.member).trim()
        : ''
    const jsonPatch = await readJsonPatchFromFlags(flags, readPipedStdin)
    const body = {
      ...(jsonPatch ?? {}),
      ...(memberRef
        ? memberRef.startsWith('tm_')
          ? { memberId: memberRef }
          : { memberId: memberRef, botId: memberRef }
        : {}),
    }
    const res = await apiRequest(
      endpoint,
      'POST',
      `/collab-teams/${encodeURIComponent(teamId)}/bindings/${encodeURIComponent(chatId)}/preview`,
      body,
    )
    printJson(res)
    return
  }

  throw new Error(`未知的 team 子命令 "${sub}"，运行 \`workmate team --help\` 查看帮助`)
}
