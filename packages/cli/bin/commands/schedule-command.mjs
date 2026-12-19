import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

function normalizeTimeHHMMSS(raw) {
  const trimmed = String(raw).trim()
  if (/^\d{1,2}:\d{2}$/.test(trimmed)) {
    const [h, m] = trimmed.split(':')
    return `${h.padStart(2, '0')}:${m}:00`
  }
  if (/^\d{1,2}:\d{2}:\d{2}$/.test(trimmed)) {
    const [h, m, s] = trimmed.split(':')
    return `${h.padStart(2, '0')}:${m}:${s}`
  }
  throw new Error(`无效的时间格式 "${raw}"，请使用 HH:MM（例如 09:30）`)
}

function buildScheduleTiming(flags, options = {}) {
  const { optional = false } = options
  const selectors = ['cron', 'daily', 'weekly', 'every', 'after'].filter((k) => flags[k] !== undefined)
  if (selectors.length > 1) {
    throw new Error('请仅指定一种定时规则（--cron、--daily、--weekly、--every 或 --after 不能同时使用）')
  }
  if (selectors.length === 0) {
    if (optional) {
      if (flags.tz !== undefined) {
        throw new Error('仅指定 --tz 无法更新定时规则，请同时指定 --cron、--daily 或 --weekly')
      }
      return undefined
    }
    throw new Error('请指定一种定时规则：--cron、--daily、--weekly、--every 或 --after')
  }
  const tz = String(flags.tz || 'Asia/Shanghai')
  if (flags.cron) {
    return { kind: 'cron', cron: { expression: String(flags.cron).trim(), time_zone: tz } }
  }
  if (flags.daily) {
    return { kind: 'daily', daily: { time: normalizeTimeHHMMSS(flags.daily), time_zone: tz } }
  }
  if (flags.weekly) {
    const raw = String(flags.weekly).trim()
    const [daysPart, timePart] = raw.split('@')
    if (!daysPart || !timePart) {
      throw new Error('--weekly 格式应为 "<星期列表>@<HH:MM>"，例如 "1,2,3,4,5@09:30"')
    }
    const weekdays = daysPart
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n) && n >= 1 && n <= 7)
    if (weekdays.length === 0) throw new Error('--weekly 星期列表须为 1..7（1=周一, 7=周日）')
    return {
      kind: 'weekly',
      weekly: { time: normalizeTimeHHMMSS(timePart), time_zone: tz, weekdays },
    }
  }
  if (flags.every) {
    const sec = Number(flags.every)
    if (!Number.isFinite(sec) || sec <= 0) throw new Error('--every 须为正秒数')
    return { kind: 'every', every_seconds: Math.round(sec) }
  }
  if (flags.after) {
    const sec = Number(flags.after)
    if (!Number.isFinite(sec) || sec <= 0) throw new Error('--after 须为正秒数')
    return { kind: 'after', after_seconds: Math.round(sec) }
  }
  return undefined
}

async function handleScheduleCreate({
  endpoint,
  flags,
  sessionId,
  useConsoleAdmin,
  apiRequest,
  adminHeaders,
  printJson,
}) {
  const title = String(flags.title || '').trim()
  const prompt = flags['prompt-file']
    ? readFileSync(resolve(String(flags['prompt-file'])), 'utf8')
    : String(flags.prompt || '').trim()
  if (!title || !prompt) {
    throw new Error('用法：workmate schedule create --title <标题> (--prompt <文本> | --prompt-file <路径>) ...')
  }
  const timing = buildScheduleTiming(flags)
  const runAs = typeof flags['run-as'] === 'string' ? flags['run-as'].trim() : ''
  if (useConsoleAdmin) {
    const botId = flags.bot ? String(flags.bot).trim() : ''
    const chatId = flags.chat ? String(flags.chat).trim() : ''
    const hasTargets = Boolean(botId && chatId)
    const binding =
      hasTargets || runAs
        ? {
            enabled: hasTargets,
            targets: hasTargets ? [{ botId, chatId }] : [],
            deliveryMode: String(flags.mode || 'chat'),
            notifyOn: String(flags.notify || 'non_empty'),
            ...(flags.intermediate ? { sendIntermediateMessages: true } : {}),
            ...(flags['skip-non-workdays'] ? { skipNonWorkdays: true } : {}),
            ...(runAs ? { runAsUnionId: runAs } : {}),
          }
        : undefined
    const data = await apiRequest(
      endpoint,
      'POST',
      '/schedules',
      {
        title,
        prompt,
        timing,
        ...(flags.once ? { targetKind: 'new_once' } : {}),
        ...(flags.cwd ? { cwd: String(flags.cwd) } : {}),
        ...(flags.preset ? { agentPreset: String(flags.preset) } : {}),
        ...(binding ? { binding } : {}),
      },
      adminHeaders(),
      { retryOnReload: false },
    )
    printJson(data)
    return
  }
  const data = await apiRequest(endpoint, 'POST', '/agent/schedules', {
    ...(sessionId ? { sessionId } : {}),
    title,
    prompt,
    timing,
    ...(flags.cwd ? { cwd: String(flags.cwd) } : {}),
    ...(flags.preset ? { agentPreset: String(flags.preset) } : {}),
    ...(flags.bot ? { botId: String(flags.bot) } : {}),
    ...(flags.chat ? { chatId: String(flags.chat) } : {}),
    ...(flags.mode ? { deliveryMode: String(flags.mode) } : {}),
    ...(flags.notify ? { notifyOn: String(flags.notify) } : {}),
    ...(flags['skip-non-workdays'] ? { skipNonWorkdays: true } : {}),
    ...(runAs ? { runAsUnionId: runAs } : {}),
  })
  printJson(data)
}

async function handleScheduleUpdate({
  endpoint,
  scheduleId,
  flags,
  useConsoleAdmin,
  apiRequest,
  adminHeaders,
  printJson,
}) {
  if (!scheduleId) {
    throw new Error(
      '用法：workmate schedule update <scheduleId> [--title <标题>] [--prompt <文本> | --prompt-file <路径>] [--daily <HH:MM> | --weekly <1,2..@HH:MM> | --cron <表达式> | --every <秒> | --after <秒>] [--tz Asia/Shanghai] [--cwd <目录>] [--preset <id>] [--pause | --resume]',
    )
  }
  if (flags.pause && flags.resume) {
    throw new Error('--pause 与 --resume 不能同时使用')
  }
  const prompt = flags['prompt-file']
    ? readFileSync(resolve(String(flags['prompt-file'])), 'utf8')
    : flags.prompt !== undefined
      ? String(flags.prompt)
      : undefined
  const timing = buildScheduleTiming(flags, { optional: true })
  const payload = {
    ...(flags.title !== undefined ? { title: String(flags.title) } : {}),
    ...(prompt !== undefined ? { prompt } : {}),
    ...(timing !== undefined ? { timing } : {}),
    ...(flags.cwd !== undefined ? { cwd: String(flags.cwd) } : {}),
    ...(flags.preset !== undefined ? { agentPreset: String(flags.preset) } : {}),
    ...(flags.pause ? { active: false } : {}),
    ...(flags.resume ? { active: true } : {}),
  }
  if (Object.keys(payload).length === 0) {
    throw new Error(
      '请至少指定一个要更新的字段（--title、--prompt、--daily/--weekly/--cron、--cwd、--preset、--pause 或 --resume）',
    )
  }
  const data = useConsoleAdmin
    ? await apiRequest(
        endpoint,
        'PATCH',
        `/schedules/${encodeURIComponent(scheduleId)}/rule`,
        payload,
        adminHeaders(),
        { retryOnReload: false },
      )
    : await apiRequest(
        endpoint,
        'PATCH',
        `/agent/schedules/${encodeURIComponent(scheduleId)}`,
        payload,
      )
  printJson(data)
}

export async function handleScheduleCommand({
  endpoint,
  positionals,
  flags,
  sessionId,
  apiRequest,
  adminHeaders,
  optionalOperatorHeaders,
  hasHostOperatorToken,
  printJson,
}) {
  const sub = positionals[1] ?? 'list'
  const useConsoleAdmin = Boolean(flags.admin) || hasHostOperatorToken
  if (sub === 'list') {
    printJson(await apiRequest(endpoint, 'GET', '/schedules'))
    return
  }
  if (sub === 'history') {
    const scheduleId = positionals[2]
    if (!scheduleId) {
      throw new Error('用法：workmate schedule history <scheduleId> [--limit <n>] [--before <cursor>]')
    }
    const params = new URLSearchParams()
    if (flags.limit) params.set('limit', String(flags.limit))
    if (flags.before) params.set('before', String(flags.before))
    const qs = params.toString()
    printJson(
      await apiRequest(
        endpoint,
        'GET',
        `/schedules/${encodeURIComponent(scheduleId)}/history${qs ? `?${qs}` : ''}`,
      ),
    )
    return
  }
  if (sub === 'clear-ended') {
    const botId = flags.bot ? String(flags.bot).trim() : ''
    printJson(
      await apiRequest(
        endpoint,
        'POST',
        '/schedules/clear-ended',
        botId ? { botId } : undefined,
        adminHeaders(),
        {
          retryOnReload: false,
        },
      ),
    )
    return
  }
  if (sub === 'unbind') {
    const scheduleId = positionals[2]
    if (!scheduleId) throw new Error('用法：workmate schedule unbind <scheduleId>')
    printJson(
      await apiRequest(
        endpoint,
        'DELETE',
        `/schedules/${encodeURIComponent(scheduleId)}`,
        undefined,
        adminHeaders(),
        { retryOnReload: false },
      ),
    )
    return
  }
  if (sub === 'create') {
    await handleScheduleCreate({
      endpoint,
      flags,
      sessionId,
      useConsoleAdmin,
      apiRequest,
      adminHeaders,
      printJson,
    })
    return
  }
  if (sub === 'update') {
    await handleScheduleUpdate({
      endpoint,
      scheduleId: positionals[2],
      flags,
      useConsoleAdmin,
      apiRequest,
      adminHeaders,
      printJson,
    })
    return
  }
  if (sub === 'delete') {
    const scheduleId = positionals[2]
    if (!scheduleId) throw new Error('用法：workmate schedule delete <scheduleId>')
    printJson(
      useConsoleAdmin
        ? await apiRequest(
            endpoint,
            'DELETE',
            `/schedules/${encodeURIComponent(scheduleId)}/task`,
            undefined,
            adminHeaders(),
            { retryOnReload: false },
          )
        : await apiRequest(endpoint, 'DELETE', `/agent/schedules/${encodeURIComponent(scheduleId)}`),
    )
    return
  }
  if (sub === 'bind') {
    const scheduleId = positionals[2]
    const botId = String(flags.bot || '').trim()
    const chatId = String(flags.chat || '').trim()
    const runAs = typeof flags['run-as'] === 'string' ? flags['run-as'].trim() : undefined
    if (!scheduleId || !botId || !chatId) {
      throw new Error(
        '用法：workmate schedule bind <scheduleId> --bot <botId> --chat <chatId> [--run-as <unionId|slug|auto>]',
      )
    }
    const data = await apiRequest(
      endpoint,
      'PUT',
      `/schedules/${encodeURIComponent(scheduleId)}`,
      {
        enabled: true,
        targets: [{ botId, chatId }],
        deliveryMode: String(flags.mode || 'chat'),
        notifyOn: String(flags.notify || 'non_empty'),
        ...(flags.intermediate ? { sendIntermediateMessages: true } : {}),
        ...(flags['skip-non-workdays'] ? { skipNonWorkdays: true } : {}),
        ...(runAs !== undefined ? { runAsUnionId: runAs } : {}),
      },
      optionalOperatorHeaders(),
    )
    printJson(data)
    return
  }
  if (sub === 'run') {
    const scheduleId = positionals[2]
    if (!scheduleId) throw new Error('用法：workmate schedule run <scheduleId>')
    printJson(
      await apiRequest(
        endpoint,
        'POST',
        `/schedules/${encodeURIComponent(scheduleId)}/run`,
        undefined,
        optionalOperatorHeaders(),
      ),
    )
    return
  }
  throw new Error(
    `未知的 schedule 子命令 "${sub}"（支持 list | create | update | delete | bind | unbind | run | history | clear-ended）`,
  )
}
