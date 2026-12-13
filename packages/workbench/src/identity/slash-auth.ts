import { describeLarkApiError, type LarkBotConfig } from '@workmate/channel-lark'
import type { MemberIdentityService } from './identity-service.js'
import type {
  BatchToolAuthBeginResult,
  BatchToolAuthVerifyResult,
  IdentitySandboxConfig,
  IdentityToolConfig,
  MemberIdentityView,
  MemberToolGrantRecord,
  MemberToolGrantStatus,
} from './types.js'

export interface SlashAuthInput {
  readonly bot: LarkBotConfig
  readonly isGroupChat: boolean
  readonly senderOpenId?: string
  readonly senderUnionId?: string
  readonly senderName?: string
  readonly senderType?: 'user' | 'bot'
  readonly args: string
  readonly reply: (text: string) => Promise<void>
  readonly sendDirectMessage?: (openId: string, text: string) => Promise<void>
}

interface AuthorizedSlashMemberContext {
  readonly identity: MemberIdentityService
  readonly config: IdentitySandboxConfig
  readonly member: MemberIdentityView
}

function statusBadge(status?: MemberToolGrantStatus): string {
  switch (status) {
    case 'authorized':
      return '✅ 已授权'
    case 'pending':
      return '⏳ 待完成授权'
    case 'expired':
      return '⚠️ 已过期'
    case 'revoked':
      return '🚫 已吊销'
    default:
      return '❌ 未授权'
  }
}

async function deliverPrivateAuthMessage(
  input: SlashAuthInput,
  dmBody: string,
  groupNotice: string,
): Promise<boolean> {
  if (!input.isGroupChat) {
    await input.reply(dmBody)
    return true
  }
  const senderOpenId = input.senderOpenId?.trim() || ''
  if (!input.sendDirectMessage || !senderOpenId) {
    await input.reply(
      `安全限制：个人授权链接不会发送到群聊，请打开与「${input.bot.name}」的私聊重试 /auth。`,
    )
    return false
  }
  try {
    await input.sendDirectMessage(senderOpenId, dmBody)
    await input.reply(groupNotice)
    return true
  } catch (err) {
    const detail = describeLarkApiError(err)
    if (detail.code === '230013') {
      await input.reply(
        `无法通过私聊向你发送专属授权链接（飞书错误 230013）：你当前不在「${input.bot.name}」飞书应用的可用范围内。请联系管理员在飞书开发者后台将你或所在部门加入该应用的「可用范围」并发布版本，或在已对你开放可用范围的其他机器人中完成 /auth all。`,
      )
      return false
    }
    if (detail.hint) {
      await input.reply(`无法通过私聊发送专属授权链接：${detail.hint}`)
      return false
    }
    const codePrefix = detail.code ? `飞书错误 ${detail.code}：` : ''
    await input.reply(
      `无法通过私聊发送专属授权链接（${codePrefix}${detail.message}），请确认你在「${input.bot.name}」应用可用范围内并尝试打开与「${input.bot.name}」的私聊后重试 /auth。`,
    )
    return false
  }
}

function createPrivateNotifier(input: SlashAuthInput): (text: string) => Promise<void> {
  if (input.isGroupChat && input.sendDirectMessage && input.senderOpenId?.trim()) {
    const openId = input.senderOpenId.trim()
    const sendDm = input.sendDirectMessage
    return (text) => sendDm(openId, text)
  }
  return input.reply
}

function formatBatchBeginDm(res: BatchToolAuthBeginResult): string {
  const started = res.items.filter((i) => i.kind === 'started')
  const linked = res.items.filter((i) => i.kind === 'linked')
  const already = res.items.filter((i) => i.kind === 'already_authorized')
  const manual = res.items.filter((i) => i.kind === 'manual')
  const failed = res.items.filter((i) => i.kind === 'failed')

  const lines: string[] = [`你的成员身份沙箱一键授权指引（沙箱：${res.memberSlug}）：`]

  if (started.length > 0) {
    lines.push('', `请依次打开以下 ${started.length} 个本人专属链接完成授权：`)
    for (const item of started) {
      lines.push(`• ${item.toolName}`)
      if (item.verificationUrl) lines.push(`  链接：${item.verificationUrl}`)
      if (item.userCode) lines.push(`  验证码：${item.userCode}`)
      if (!item.verificationUrl) lines.push(`  说明：${item.message}`)
    }
    lines.push(
      '',
      '全部在浏览器确认后将自动检测生效并私聊通知你（无需手动操作；如长时间未收到回执，可在本私聊回复 `/auth complete` 立即收尾）。',
    )
  }

  if (linked.length > 0) {
    lines.push(
      '',
      '自动联动工具（无需单独授权）：',
      ...linked.map((i) => `• ${i.toolName}：${i.message}`),
    )
  }

  if (already.length > 0) {
    lines.push(
      '',
      `已就绪（${already.length} 项）：${already.map((i) => i.toolName).join('、')}`,
    )
  }

  if (manual.length > 0) {
    lines.push('', '其他可选补充：', ...manual.map((i) => `• ${i.toolName}：${i.message}`))
  }

  if (failed.length > 0) {
    lines.push('', '发起失败项：', ...failed.map((i) => `• ${i.toolName}：${i.message}`))
  }

  lines.push('', '提示：以上授权链接仅限你本人使用，请勿转发给他人。')
  return lines.join('\n')
}

function formatBatchVerifySummary(
  title: string,
  res: BatchToolAuthVerifyResult,
  emptyMessage: string,
): string {
  if (res.items.length === 0) return emptyMessage
  const lines = [
    `${title}（沙箱：${res.memberSlug} · 成功 ${res.authorizedCount} / 待确认 ${res.pendingCount} / 失败 ${res.failedCount}）：`,
    ...res.items.map((item) => `- ${item.toolName}: ${statusBadge(item.status)} ${item.message}`),
  ]
  return lines.join('\n')
}

async function handleBatchBegin(
  identity: MemberIdentityService,
  input: SlashAuthInput,
  member: { readonly unionId: string; readonly displayName: string },
  force: boolean,
): Promise<void> {
  const res = await identity.beginAuthAll({
    unionIdOrSlug: member.unionId,
    displayName: member.displayName,
    botId: input.bot.id,
    force,
  })
  const hasPrivateLinks = res.items.some((i) => i.kind === 'started' && Boolean(i.verificationUrl))
  const body = formatBatchBeginDm(res)
  if (!hasPrivateLinks) {
    await input.reply(body)
    return
  }
  const startedToolNames = res.items.filter((i) => i.kind === 'started').map((i) => i.toolName)
  const delivered = await deliverPrivateAuthMessage(
    input,
    body,
    `已通过私聊向你一次性发送 ${res.startedCount} 项待授权工具的专属链接，请前往与「${input.bot.name}」的私聊依次打开确认，完成后将自动生效并私聊通知你（无需回群手动回复 /auth complete）。`,
  )
  if (delivered && startedToolNames.length > 0) {
    identity.watchPendingAuth({
      unionId: member.unionId,
      toolNames: startedToolNames,
      notify: createPrivateNotifier(input),
    })
  }
}

async function resolveAuthorizedSlashMember(
  identity: MemberIdentityService | undefined,
  input: SlashAuthInput,
): Promise<AuthorizedSlashMemberContext | undefined> {
  if (!identity) {
    await input.reply('当前实例未初始化成员身份沙箱服务。')
    return undefined
  }
  const config = identity.getConfig()
  if (!config.enabled) {
    await input.reply(
      '当前团队开发机尚未开启成员身份沙箱（管理员可运行 `workmate identity enable` 开启）。',
    )
    return undefined
  }
  if (input.senderType && input.senderType !== 'user') {
    await input.reply('安全限制：/auth 仅允许真人成员操作本人的身份沙箱。')
    return undefined
  }

  const resolved = identity.resolveCanonicalMemberId({
    botId: input.bot.id,
    ...(input.senderUnionId ? { unionId: input.senderUnionId } : {}),
    ...(input.senderOpenId ? { openId: input.senderOpenId } : {}),
    ...(input.senderName ? { displayName: input.senderName } : {}),
  })
  if (!resolved.unionId) {
    await input.reply('无法识别你的飞书成员身份，请重试或联系管理员。')
    return undefined
  }

  const member = identity.ensureMember({
    unionId: resolved.unionId,
    ...(resolved.displayName ? { displayName: resolved.displayName } : {}),
  })
  if (member.status !== 'active') {
    await input.reply('你的成员身份沙箱当前已被管理员停用，请联系管理员恢复。')
    return undefined
  }
  return { identity, config, member }
}

async function handleAuthHelp(input: SlashAuthInput): Promise<void> {
  await input.reply(
    [
      '成员身份沙箱自助命令（仅操作本人沙箱）：',
      '/auth all（或 /auth start） - 一键发起所有待授权工具（链接汇总私聊发送）',
      '/auth complete [工具名|all] - 一键完成全部挂起授权（含联动工具校验），或完成单个工具',
      '/auth verify [工具名|all] - 一键校验全部或单个工具授权有效性',
      '/auth 或 /auth status - 查看本人各工具授权状态',
      '/auth <工具名> - 单独发起指定工具的本人专属授权',
      '/auth git <作者名> <邮箱> - 配置本人默认 Git 提交身份',
      '/auth git list | set <规则名> <目录或远程URL模式> <作者名> <邮箱> | rm <规则名> - 按仓库/远程域名单独覆盖 Git 身份',
      '/auth reset [工具名] - 清空本人全部或单个工具的沙箱凭证',
    ].join('\n'),
  )
}

function formatToolStatusExtra(
  tool: IdentityToolConfig,
  member: MemberIdentityView,
  grant: MemberToolGrantRecord | undefined,
): string {
  if (tool.mode === 'git') {
    const ruleSuffix =
      member.gitRules && member.gitRules.length > 0
        ? `，另含 ${member.gitRules.length} 条仓库覆盖规则`
        : ''
    return member.gitName
      ? `（作者：${member.gitName}${ruleSuffix}）`
      : `（未配置默认作者，发 /auth git <姓名> <邮箱>${ruleSuffix}）`
  }
  return grant?.authMeta?.accountLabel ? `（${grant.authMeta.accountLabel}）` : ''
}

async function handleAuthStatus(
  input: SlashAuthInput,
  config: IdentitySandboxConfig,
  member: MemberIdentityView,
): Promise<void> {
  const grantMap = new Map(member.grants.map((g) => [g.toolName, g]))
  const toolLines = config.tools
    .filter((t) => t.enabled)
    .map((tool) => {
      const grant = grantMap.get(tool.name)
      const extra = formatToolStatusExtra(tool, member, grant)
      return `- ${tool.name} [${tool.mode}]: ${statusBadge(grant?.status)}${extra}`
    })
  await input.reply(
    [
      `你的成员身份沙箱：${member.slug}`,
      ...(toolLines.length > 0 ? toolLines : ['（当前未配置任何隔离工具）']),
      '',
      '推荐流程：发送 `/auth all` 一键获取全部授权链接 → 点完后发送 `/auth complete` 一次性完成。',
    ].join('\n'),
  )
}

async function handleAuthGitList(input: SlashAuthInput, member: MemberIdentityView): Promise<void> {
  const rules = member.gitRules ?? []
  const defaultSummary = member.gitName
    ? `${member.gitName}${member.gitEmail ? '（已配置邮箱）' : '（未配置邮箱）'}`
    : '未配置（私有仓库仍会尊重本地 .git/config）'
  const ruleLines =
    rules.length > 0
      ? [
          '- 仓库/远程覆盖规则：',
          ...rules.map(
            (r) =>
              `  • ${r.id} [${r.matchType}: ${r.pattern}] → ${r.gitName ?? '(沿用默认)'}${r.gitEmail ? '（已配置邮箱）' : ''}`,
          ),
        ]
      : ['- 仓库/远程覆盖规则：无']

  const lines = [
    `本人 Git 沙箱配置（${member.slug}）：`,
    `- 默认身份：${defaultSummary}`,
    ...ruleLines,
    '',
    '用法：',
    '• /auth git <默认姓名> <默认邮箱>',
    '• /auth git set <规则名> <仓库目录或远程URL模式> <姓名> <邮箱>',
    '• /auth git rm <规则名>',
  ]
  await input.reply(lines.join('\n'))
}

async function handleAuthGitSet(
  identity: MemberIdentityService,
  input: SlashAuthInput,
  member: MemberIdentityView,
  tokens: readonly string[],
): Promise<void> {
  const ruleId = tokens[2]?.trim() ?? ''
  const pattern = tokens[3]?.trim() ?? ''
  const gitName = tokens[4]?.trim() ?? ''
  const gitEmail = tokens[5]?.trim() ?? ''
  if (!ruleId || !pattern || !gitName || !gitEmail) {
    await input.reply(
      '用法：/auth git set <规则名> <仓库目录或远程URL模式> <提交者姓名> <提交者邮箱>',
    )
    return
  }
  const matchType = /^(https?:\/\/|ssh:\/\/|\*)/i.test(pattern) ? 'remote' : 'gitdir'
  try {
    const { rule } = identity.upsertMemberGitRule(member.unionId, {
      id: ruleId,
      matchType,
      pattern,
      gitName,
      gitEmail,
    })
    await input.reply(
      `已保存本人 Git 覆盖规则「${rule.id}」[${rule.matchType}: ${rule.pattern}]（作者：${rule.gitName}）。`,
    )
  } catch (err) {
    await input.reply(`保存 Git 规则失败：${err instanceof Error ? err.message : String(err)}`)
  }
}

async function handleAuthGitRemove(
  identity: MemberIdentityService,
  input: SlashAuthInput,
  member: MemberIdentityView,
  tokens: readonly string[],
): Promise<void> {
  const ruleId = tokens[2]?.trim() ?? ''
  if (!ruleId) {
    await input.reply('用法：/auth git rm <规则名>')
    return
  }
  const { removed } = identity.removeMemberGitRule(member.unionId, ruleId)
  await input.reply(
    removed ? `已删除本人 Git 覆盖规则「${ruleId}」。` : `未找到名为「${ruleId}」的 Git 覆盖规则。`,
  )
}

async function handleAuthGitDefault(
  identity: MemberIdentityService,
  input: SlashAuthInput,
  member: MemberIdentityView,
  tokens: readonly string[],
): Promise<void> {
  const gitName = tokens[1]?.trim() ?? ''
  const gitEmail = tokens[2]?.trim() ?? ''
  if (!gitName || !gitEmail) {
    await input.reply('用法：/auth git <提交者姓名> <提交者邮箱>（或 /auth git list | set | rm）')
    return
  }
  identity.ensureMember({ unionId: member.unionId, gitName, gitEmail })
  await input.reply(`已更新你本人沙箱的默认 Git 提交身份（作者：${gitName}）。`)
}

async function handleAuthGitCommand(
  identity: MemberIdentityService,
  input: SlashAuthInput,
  member: MemberIdentityView,
  tokens: readonly string[],
): Promise<void> {
  const sub = (tokens[1] ?? '').trim().toLowerCase()
  if (!sub || sub === 'list' || sub === 'status') {
    await handleAuthGitList(input, member)
    return
  }
  if (sub === 'set' || sub === 'add') {
    await handleAuthGitSet(identity, input, member, tokens)
    return
  }
  if (sub === 'rm' || sub === 'remove' || sub === 'del' || sub === 'delete') {
    await handleAuthGitRemove(identity, input, member, tokens)
    return
  }
  await handleAuthGitDefault(identity, input, member, tokens)
}

async function handleAuthReset(
  identity: MemberIdentityService,
  input: SlashAuthInput,
  member: MemberIdentityView,
  tokens: readonly string[],
): Promise<void> {
  const targetTool = tokens[1]?.trim() || undefined
  const res = await identity.resetMemberAsync(member.unionId, targetTool)
  await input.reply(
    targetTool
      ? `已清空你本人沙箱中 "${targetTool}" 的凭证与授权记录（清理 ${res.clearedGrants} 条）。`
      : `已清空你本人沙箱的全部凭证与授权记录（清理 ${res.clearedGrants} 条）。`,
  )
}

async function handleAuthComplete(
  identity: MemberIdentityService,
  input: SlashAuthInput,
  member: MemberIdentityView,
  tokens: readonly string[],
): Promise<void> {
  const toolArg = tokens[1]?.trim() ?? ''
  if (!toolArg || toolArg.toLowerCase() === 'all') {
    const res = await identity.completeAuthAll({ unionIdOrSlug: member.unionId })
    await input.reply(
      formatBatchVerifySummary(
        '一键完成授权结果',
        res,
        '当前没有待完成（pending）的工具授权。如需开始，请先发送 `/auth all`。',
      ),
    )
    return
  }
  const tokenArg = tokens[2]?.trim() || undefined
  try {
    const res = await identity.completeAuth({
      unionIdOrSlug: member.unionId,
      toolName: toolArg,
      ...(tokenArg ? { token: tokenArg } : {}),
    })
    await input.reply(res.message)
  } catch (err) {
    await input.reply(`完成授权失败：${err instanceof Error ? err.message : String(err)}`)
  }
}

async function handleAuthVerify(
  identity: MemberIdentityService,
  input: SlashAuthInput,
  member: MemberIdentityView,
  tokens: readonly string[],
): Promise<void> {
  const toolArg = tokens[1]?.trim() ?? ''
  if (!toolArg || toolArg.toLowerCase() === 'all') {
    const res = await identity.verifyAuthAll({ unionIdOrSlug: member.unionId })
    await input.reply(
      formatBatchVerifySummary('全部工具授权校验结果', res, '当前未配置任何隔离工具。'),
    )
    return
  }
  try {
    const res = await identity.verifyAuth({
      unionIdOrSlug: member.unionId,
      toolName: toolArg,
    })
    await input.reply(res.message)
  } catch (err) {
    await input.reply(`校验授权失败：${err instanceof Error ? err.message : String(err)}`)
  }
}

async function handleSingleToolBegin(
  identity: MemberIdentityService,
  input: SlashAuthInput,
  member: MemberIdentityView,
  action: string,
  tokens: readonly string[],
): Promise<void> {
  const toolName = action === 'begin' ? tokens[1]?.trim() ?? '' : tokens[0]?.trim() ?? ''
  if (!toolName || toolName.toLowerCase() === 'all') {
    await handleBatchBegin(identity, input, member, false)
    return
  }
  try {
    const res = await identity.beginAuth({
      unionIdOrSlug: member.unionId,
      toolName,
      displayName: member.displayName,
      botId: input.bot.id,
    })
    if (res.status === 'authorized' || res.manual || (res.sourceTool && !res.verificationUrl)) {
      await input.reply(res.message)
      return
    }
    const dmLines = [
      `你的「${toolName}」本人专属授权指引（沙箱：${res.memberSlug}）：`,
      ...(res.verificationUrl ? [`授权链接：${res.verificationUrl}`] : []),
      ...(res.userCode ? [`验证码：${res.userCode}`] : []),
      '',
      res.message,
      '确认授权后将自动检测生效并私聊通知你（无需手动操作；如长时间未刷新可在本私聊回复 /auth complete）。',
      '提示：该授权链接仅限你本人使用，请勿转发给他人。',
    ]
    const delivered = await deliverPrivateAuthMessage(
      input,
      dmLines.join('\n'),
      `已通过私聊向你发送「${toolName}」的本人专属授权链接，请前往与「${input.bot.name}」的私聊打开确认，完成后将自动生效并私聊通知你。`,
    )
    if (delivered && res.status === 'pending') {
      identity.watchPendingAuth({
        unionId: member.unionId,
        toolNames: [toolName],
        notify: createPrivateNotifier(input),
      })
    }
  } catch (err) {
    await input.reply(`发起 "${toolName}" 授权失败：${err instanceof Error ? err.message : String(err)}`)
  }
}

export async function handleIdentitySlashAuth(
  identity: MemberIdentityService | undefined,
  input: SlashAuthInput,
): Promise<void> {
  const authCtx = await resolveAuthorizedSlashMember(identity, input)
  if (!authCtx) return

  const tokens = input.args.trim().split(/\s+/).filter(Boolean)
  const action = (tokens[0] ?? 'status').toLowerCase()

  switch (action) {
    case 'help':
      await handleAuthHelp(input)
      return
    case 'status':
      await handleAuthStatus(input, authCtx.config, authCtx.member)
      return
    case 'all':
    case 'start': {
      const force = tokens.includes('--force') || tokens.includes('force')
      await handleBatchBegin(authCtx.identity, input, authCtx.member, force)
      return
    }
    case 'git':
      await handleAuthGitCommand(authCtx.identity, input, authCtx.member, tokens)
      return
    case 'reset':
      await handleAuthReset(authCtx.identity, input, authCtx.member, tokens)
      return
    case 'complete':
      await handleAuthComplete(authCtx.identity, input, authCtx.member, tokens)
      return
    case 'verify':
      await handleAuthVerify(authCtx.identity, input, authCtx.member, tokens)
      return
    default:
      await handleSingleToolBegin(authCtx.identity, input, authCtx.member, action, tokens)
  }
}
