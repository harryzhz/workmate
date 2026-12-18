import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

export async function handleReminderCommand({
  endpoint,
  positionals,
  flags,
  sessionId,
  apiRequest,
  adminHeaders,
  optionalOperatorHeaders,
  parseMentions,
  printJson,
  readPipedStdin,
}) {
  const sub = positionals[1] ?? 'list'
  if (sub === 'list') {
    const status = String(flags.status || 'active').trim()
    const data = await apiRequest(
      endpoint,
      'GET',
      `/reminders?status=${encodeURIComponent(status)}`,
    )
    printJson(data)
    return
  }

  if (sub === 'create') {
    const title = String(flags.title || '').trim()
    const prompt = flags['prompt-file']
      ? readFileSync(resolve(String(flags['prompt-file'])), 'utf8').trim()
      : flags.prompt
        ? String(flags.prompt).trim()
        : (await readPipedStdin()).trim()
    if (!title || !prompt) {
      throw new Error(
        '用法：workmate reminder create --title <标题> (--at "<YYYY-MM-DD HH:mm>" | --after <秒>) (--prompt <文本> | --prompt-file <路径>)',
      )
    }
    const mentions = parseMentions(flags.mention)
    const ccMentions = parseMentions(flags.cc)
    const worktree =
      flags.worktree && flags.branch
        ? {
            worktreePath: resolve(String(flags.worktree)),
            branch: String(flags.branch).trim(),
            ...(flags.pr ? { prUrl: String(flags.pr).trim() } : {}),
          }
        : undefined
    const payload = {
      ...(sessionId ? { sessionId } : {}),
      ...(flags.bot ? { botId: String(flags.bot) } : {}),
      ...(flags.chat ? { chatId: String(flags.chat) } : {}),
      ...(flags.user ? { userOpenId: String(flags.user) } : {}),
      ...(flags['reply-to'] ? { replyToMessageId: String(flags['reply-to']) } : {}),
      ...(flags.mode ? { deliveryMode: String(flags.mode) } : {}),
      ...(flags.kind ? { kind: String(flags.kind).trim() } : {}),
      ...(flags.cwd ? { workingDir: resolve(String(flags.cwd)) } : {}),
      ...(flags.reason ? { reason: String(flags.reason).trim() } : {}),
      ...(flags.urgency ? { urgency: String(flags.urgency).trim() } : {}),
      ...(flags.at ? { at: String(flags.at).trim() } : {}),
      ...(flags.after !== undefined ? { afterSeconds: Number(flags.after) } : {}),
      ...(mentions.length > 0 ? { mentions } : {}),
      ...(ccMentions.length > 0 ? { ccMentions } : {}),
      ...(worktree ? { worktree } : {}),
      title,
      prompt,
    }
    const data = await apiRequest(endpoint, 'POST', '/reminders', payload)
    printJson(data)
    return
  }

  if (sub === 'update') {
    const reminderId = positionals[2]
    if (!reminderId) {
      throw new Error(
        '用法：workmate reminder update <reminderId> [--title ...] [--at ...] [--prompt ...] [--mention ...] [--cc ...]',
      )
    }
    const prompt = flags['prompt-file']
      ? readFileSync(resolve(String(flags['prompt-file'])), 'utf8').trim()
      : flags.prompt !== undefined
        ? String(flags.prompt).trim()
        : undefined
    const mentions = flags.mention !== undefined ? parseMentions(flags.mention) : undefined
    const ccMentions = flags.cc !== undefined ? parseMentions(flags.cc) : undefined
    const data = await apiRequest(
      endpoint,
      'PUT',
      `/reminders/${encodeURIComponent(reminderId)}`,
      {
        ...(sessionId ? { sessionId } : {}),
        ...(flags.title !== undefined ? { title: String(flags.title) } : {}),
        ...(flags.at !== undefined ? { at: String(flags.at) } : {}),
        ...(flags.reason !== undefined ? { reason: String(flags.reason) } : {}),
        ...(prompt !== undefined ? { prompt } : {}),
        ...(mentions !== undefined ? { mentions } : {}),
        ...(ccMentions !== undefined ? { ccMentions } : {}),
      },
      optionalOperatorHeaders(),
    )
    printJson(data)
    return
  }

  if (sub === 'approve') {
    const reminderId = positionals[2]
    if (!reminderId) throw new Error('用法：workmate reminder approve <reminderId>')
    const data = await apiRequest(
      endpoint,
      'POST',
      `/reminders/${encodeURIComponent(reminderId)}/approve`,
      undefined,
      adminHeaders(),
      { retryOnReload: false },
    )
    printJson(data)
    return
  }

  if (sub === 'cancel' || sub === 'run') {
    const reminderId = positionals[2]
    if (!reminderId) throw new Error(`用法：workmate reminder ${sub} <reminderId>`)
    const data = await apiRequest(
      endpoint,
      'POST',
      `/reminders/${encodeURIComponent(reminderId)}/${sub}`,
      undefined,
      optionalOperatorHeaders(),
    )
    printJson(data)
    return
  }

  if (sub === 'delete') {
    const reminderId = positionals[2]
    if (!reminderId) throw new Error('用法：workmate reminder delete <reminderId>')
    printJson(
      await apiRequest(
        endpoint,
        'DELETE',
        `/reminders/${encodeURIComponent(reminderId)}`,
        undefined,
        optionalOperatorHeaders(),
        { retryOnReload: false },
      ),
    )
    return
  }

  throw new Error(
    `未知的 reminder 子命令 "${sub}"（支持 list | create | update | approve | cancel | run | delete）`,
  )
}
