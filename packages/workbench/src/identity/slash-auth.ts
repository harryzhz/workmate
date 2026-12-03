import type { LarkBotConfig } from '@workmate/channel-lark'
import type { MemberIdentityService } from './identity-service.js'
import type { MemberToolGrantStatus } from './types.js'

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
): Promise<void> {
  if (!input.isGroupChat) {
    await input.reply(dmBody)
    return
  }
  const senderOpenId = input.senderOpenId?.trim() || ''
  if (!input.sendDirectMessage || !senderOpenId) {
    await input.reply(
      `安全限制：个人授权链接不会发送到群聊，请打开与「${input.bot.name}」的私聊重试 /auth。`,
    )
    return
  }
  try {
    await input.sendDirectMessage(senderOpenId, dmBody)
    await input.reply(groupNotice)
  } catch (err) {
    await input.reply(
      `无法通过私聊发送专属授权链接（${err instanceof Error ? err.message : String(err)}），请先与「${input.bot.name}」建立私聊后再发送 /auth。`,
    )
  }
}

export async function handleIdentitySlashAuth(
  identity: MemberIdentityService | undefined,
  input: SlashAuthInput,
): Promise<void> {
  if (!identity) {
    await input.reply('当前实例未初始化成员身份沙箱服务。')
    return
  }
  const config = identity.getConfig()
  if (!config.enabled) {
    await input.reply(
      '当前团队开发机尚未开启成员身份沙箱（管理员可运行 `workmate identity enable` 开启）。',
    )
    return
  }

  if (input.senderType && input.senderType !== 'user') {
    await input.reply('安全限制：/auth 仅允许真人成员操作本人的身份沙箱。')
    return
  }

  const resolved = identity.resolveCanonicalMemberId({
    botId: input.bot.id,
    ...(input.senderUnionId ? { unionId: input.senderUnionId } : {}),
    ...(input.senderOpenId ? { openId: input.senderOpenId } : {}),
    ...(input.senderName ? { displayName: input.senderName } : {}),
  })
  if (!resolved.unionId) {
    await input.reply('无法识别你的飞书成员身份，请重试或联系管理员。')
    return
  }

  const member = identity.ensureMember({
    unionId: resolved.unionId,
    ...(resolved.displayName ? { displayName: resolved.displayName } : {}),
  })
  if (member.status !== 'active') {
    await input.reply('你的成员身份沙箱当前已被管理员停用，请联系管理员恢复。')
    return
  }

  const tokens = input.args.trim().split(/\s+/).filter(Boolean)
  const action = (tokens[0] ?? 'status').toLowerCase()

  if (action === 'help') {
    await input.reply(
      [
        '成员身份沙箱自助命令（仅操作本人沙箱）：',
        '/auth 或 /auth status - 查看本人各工具授权状态',
        '/auth <工具名> - 私聊获取该工具的本人专属授权链接',
        '/auth complete <工具名> [验证码/令牌] - 完成挂起的工具授权',
        '/auth verify <工具名> - 重新校验该工具授权是否有效',
        '/auth git <作者名> <邮箱> - 配置本人沙箱 Git 提交者信息',
        '/auth reset [工具名] - 清空本人全部或单个工具的沙箱凭证',
      ].join('\n'),
    )
    return
  }

  if (action === 'status') {
    const grantMap = new Map(member.grants.map((g) => [g.toolName, g]))
    const toolLines = config.tools
      .filter((t) => t.enabled)
      .map((tool) => {
        const grant = grantMap.get(tool.name)
        const extra =
          tool.mode === 'git'
            ? member.gitName
              ? `（作者：${member.gitName}）`
              : '（未配置作者，发 /auth git <姓名> <邮箱>）'
            : grant?.authMeta?.accountLabel
              ? `（${grant.authMeta.accountLabel}）`
              : ''
        return `- ${tool.name} [${tool.mode}]: ${statusBadge(grant?.status)}${extra}`
      })
    await input.reply(
      [
        `你的成员身份沙箱：${member.slug}`,
        ...(toolLines.length > 0 ? toolLines : ['（当前未配置任何隔离工具）']),
        '',
        '常用操作：/auth <工具名> 发起授权｜/auth complete <工具名> 完成授权｜/auth verify <工具名> 校验状态',
      ].join('\n'),
    )
    return
  }

  if (action === 'git') {
    const gitName = tokens[1]?.trim() ?? ''
    const gitEmail = tokens[2]?.trim() ?? ''
    if (!gitName || !gitEmail) {
      await input.reply('用法：/auth git <提交者姓名> <提交者邮箱>')
      return
    }
    identity.ensureMember({
      unionId: member.unionId,
      gitName,
      gitEmail,
    })
    await input.reply(`已更新你本人沙箱的 Git 提交身份（作者：${gitName}）。`)
    return
  }

  if (action === 'reset') {
    const targetTool = tokens[1]?.trim() || undefined
    const res = identity.resetMember(member.unionId, targetTool)
    await input.reply(
      targetTool
        ? `已清空你本人沙箱中 "${targetTool}" 的凭证与授权记录（清理 ${res.clearedGrants} 条）。`
        : `已清空你本人沙箱的全部凭证与授权记录（清理 ${res.clearedGrants} 条）。`,
    )
    return
  }

  if (action === 'complete') {
    const toolName = tokens[1]?.trim() ?? ''
    const tokenArg = tokens[2]?.trim() || undefined
    if (!toolName) {
      await input.reply('用法：/auth complete <工具名> [token]')
      return
    }
    try {
      const res = await identity.completeAuth({
        unionIdOrSlug: member.unionId,
        toolName,
        ...(tokenArg ? { token: tokenArg } : {}),
      })
      await input.reply(res.message)
    } catch (err) {
      await input.reply(`完成授权失败：${err instanceof Error ? err.message : String(err)}`)
    }
    return
  }

  if (action === 'verify') {
    const toolName = tokens[1]?.trim() ?? ''
    if (!toolName) {
      await input.reply('用法：/auth verify <工具名>')
      return
    }
    try {
      const res = await identity.verifyAuth({
        unionIdOrSlug: member.unionId,
        toolName,
      })
      await input.reply(res.message)
    } catch (err) {
      await input.reply(`校验授权失败：${err instanceof Error ? err.message : String(err)}`)
    }
    return
  }

  const toolName = action === 'begin' ? tokens[1]?.trim() ?? '' : tokens[0]?.trim() ?? ''
  if (!toolName) {
    await input.reply('用法：/auth <工具名>（可先发 /auth status 查看已配置工具列表）')
    return
  }
  try {
    const res = await identity.beginAuth({
      unionIdOrSlug: member.unionId,
      toolName,
      displayName: member.displayName,
      botId: input.bot.id,
    })
    if (res.status === 'authorized') {
      await input.reply(res.message)
      return
    }
    const dmLines = [
      `你的「${toolName}」本人专属授权指引（沙箱：${res.memberSlug}）：`,
      ...(res.verificationUrl ? [`授权链接：${res.verificationUrl}`] : []),
      ...(res.userCode ? [`验证码：${res.userCode}`] : []),
      '',
      res.message,
      '提示：该授权链接仅限你本人使用，请勿转发给他人。',
    ]
    await deliverPrivateAuthMessage(
      input,
      dmLines.join('\n'),
      `已通过私聊向你发送「${toolName}」的本人专属授权链接，请前往与「${input.bot.name}」的私聊完成授权。`,
    )
  } catch (err) {
    await input.reply(`发起 "${toolName}" 授权失败：${err instanceof Error ? err.message : String(err)}`)
  }
}
