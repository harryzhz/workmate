import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { formatMemoryListCompact } from './compact-output.mjs'

export async function handleMemoryCommand({
  endpoint,
  positionals,
  flags,
  sessionId,
  apiRequest,
  adminHeaders,
  optionalOperatorHeaders,
  printJson,
  readPipedStdin,
}) {
  const sub = positionals[1] ?? 'list'
  const hostOpHeaders = () => optionalOperatorHeaders?.()

  if (sub === 'facets') {
    const params = new URLSearchParams()
    if (sessionId) params.set('sessionId', sessionId)
    if (flags.bot) params.set('botId', String(flags.bot))
    const qs = params.toString()
    printJson(
      await apiRequest(endpoint, 'GET', `/memory/facets${qs ? `?${qs}` : ''}`, undefined, hostOpHeaders()),
    )
    return
  }

  if (sub === 'list' || sub === 'search') {
    const params = new URLSearchParams()
    if (sessionId) params.set('sessionId', sessionId)
    if (flags.bot) params.set('botId', String(flags.bot))
    if (flags.scope) params.set('scope', String(flags.scope))
    if (flags['scope-id']) params.set('scopeId', String(flags['scope-id']))
    if (flags.type) params.set('type', String(flags.type))
    if (flags.status) params.set('status', String(flags.status))
    if (flags.limit) params.set('limit', String(flags.limit))
    if (sub === 'search') {
      const q = positionals.slice(2).join(' ').trim() || String(flags.query || flags.q || '').trim()
      if (!q) throw new Error('用法：workmate memory search "<关键词>" [--bot <botId>]')
      params.set('q', q)
    } else if (flags.query || flags.q) {
      params.set('q', String(flags.query || flags.q).trim())
    }
    const data = await apiRequest(endpoint, 'GET', `/memory?${params.toString()}`, undefined, hostOpHeaders())
    if (flags.compact) {
      process.stdout.write(formatMemoryListCompact(data))
      return
    }
    printJson(data)
    return
  }

  if (sub === 'get') {
    const ids = positionals
      .slice(2)
      .flatMap((token) => String(token).split(','))
      .map((s) => s.trim())
      .filter(Boolean)
    if (ids.length === 0) throw new Error('用法：workmate memory get <memoryId> [<memoryId2> ...]')
    const params = new URLSearchParams()
    if (sessionId) params.set('sessionId', sessionId)
    if (flags.bot) params.set('botId', String(flags.bot))
    if (ids.length === 1) {
      const qs = params.toString()
      printJson(
        await apiRequest(
          endpoint,
          'GET',
          `/memory/${encodeURIComponent(ids[0])}${qs ? `?${qs}` : ''}`,
          undefined,
          hostOpHeaders(),
        ),
      )
      return
    }
    params.set('ids', ids.join(','))
    printJson(
      await apiRequest(
        endpoint,
        'GET',
        `/memory/batch?${params.toString()}`,
        undefined,
        hostOpHeaders(),
      ),
    )
    return
  }

  if (sub === 'upsert') {
    const type = String(flags.type || '').trim()
    const title = String(flags.title || '').trim()
    const content = flags['content-file']
      ? readFileSync(resolve(String(flags['content-file'])), 'utf8').trim()
      : flags.content
        ? String(flags.content).trim()
        : (await readPipedStdin()).trim()
    if (!type || !title || !content) {
      throw new Error(
        '用法：workmate memory upsert --type <feedback|user|project|reference> --title <标题> (--content <正文> | --content-file <路径>)',
      )
    }
    const payload = {
      ...(sessionId ? { sessionId } : {}),
      ...(flags.bot ? { botId: String(flags.bot) } : {}),
      ...(flags.scope ? { scope: String(flags.scope) } : {}),
      ...(flags['scope-id'] ? { scopeId: String(flags['scope-id']) } : {}),
      ...(flags.tags ? { tags: String(flags.tags) } : {}),
      ...(flags.confidence ? { confidence: String(flags.confidence) } : {}),
      ...(flags.supersedes ? { supersedesId: String(flags.supersedes) } : {}),
      ...(flags.reason ? { supersedeReason: String(flags.reason) } : {}),
      ...(flags.pin ? { pinned: true } : {}),
      type,
      title,
      content,
    }
    printJson(await apiRequest(endpoint, 'POST', '/memory', payload, hostOpHeaders()))
    return
  }

  if (sub === 'supersede') {
    const oldIds = positionals
      .slice(2)
      .flatMap((token) => String(token).split(','))
      .map((s) => s.trim())
      .filter(Boolean)
    const reason = String(flags.reason || '').trim()
    if (oldIds.length === 0 || !reason) {
      throw new Error(
        '用法：workmate memory supersede <oldId1> [<oldId2> ...] --reason <原因> [--into <targetId> | --type <type> --title <标题> --content <正文>]',
      )
    }
    const intoId = flags.into ? String(flags.into).trim() : undefined
    const content = flags['content-file']
      ? readFileSync(resolve(String(flags['content-file'])), 'utf8').trim()
      : flags.content
        ? String(flags.content).trim()
        : undefined
    const commonPayload = {
      ...(sessionId ? { sessionId } : {}),
      ...(flags.bot ? { botId: String(flags.bot) } : {}),
      reason,
      ...(intoId ? { intoId } : {}),
      ...(flags.type ? { type: String(flags.type) } : {}),
      ...(flags.title ? { title: String(flags.title) } : {}),
      ...(content ? { content } : {}),
      ...(flags.scope ? { scope: String(flags.scope) } : {}),
      ...(flags['scope-id'] ? { scopeId: String(flags['scope-id']) } : {}),
      ...(flags.tags ? { tags: String(flags.tags) } : {}),
      ...(flags.confidence ? { confidence: String(flags.confidence) } : {}),
      ...(flags.pin ? { pinned: true } : {}),
    }
    if (oldIds.length === 1) {
      printJson(
        await apiRequest(
          endpoint,
          'POST',
          `/memory/${encodeURIComponent(oldIds[0])}/supersede`,
          commonPayload,
          hostOpHeaders(),
        ),
      )
      return
    }
    printJson(
      await apiRequest(
        endpoint,
        'POST',
        '/memory/supersede',
        { ...commonPayload, oldIds },
        hostOpHeaders(),
      ),
    )
    return
  }

  if (sub === 'verify') {
    const ids = positionals
      .slice(2)
      .flatMap((token) => String(token).split(','))
      .map((s) => s.trim())
      .filter(Boolean)
    if (ids.length === 0) {
      throw new Error('用法：workmate memory verify <memoryId> [<memoryId2> ...] [--bot <botId>]')
    }
    const payload = {
      ...(sessionId ? { sessionId } : {}),
      ...(flags.bot ? { botId: String(flags.bot) } : {}),
      ids,
    }
    printJson(await apiRequest(endpoint, 'POST', '/memory/verify', payload, hostOpHeaders()))
    return
  }

  if (sub === 'update') {
    const memoryId = positionals[2]
    if (!memoryId) {
      throw new Error(
        '用法：workmate memory update <memoryId> [--title <标题>] [--content <正文> | --content-file <路径>] [--type ...] [--scope ...] [--tags a,b] [--confidence high|medium] [--status ...] [--pin|--unpin]',
      )
    }
    const content = flags['content-file']
      ? readFileSync(resolve(String(flags['content-file'])), 'utf8').trim()
      : flags.content !== undefined
        ? String(flags.content).trim()
        : undefined
    // Validate business patch fields BEFORE attaching caller context (`sessionId`/`botId`)
    // so empty `workmate memory update <id>` is never bypassed.
    const patchFields = {
      ...(flags.scope !== undefined ? { scope: String(flags.scope) } : {}),
      ...(flags['scope-id'] !== undefined ? { scopeId: String(flags['scope-id']) } : {}),
      ...(flags.type !== undefined ? { type: String(flags.type) } : {}),
      ...(flags.title !== undefined ? { title: String(flags.title) } : {}),
      ...(content !== undefined ? { content } : {}),
      ...(flags.tags !== undefined ? { tags: String(flags.tags) } : {}),
      ...(flags.confidence !== undefined ? { confidence: String(flags.confidence) } : {}),
      ...(flags.status !== undefined ? { status: String(flags.status) } : {}),
      ...(flags.pin ? { pinned: true } : flags.unpin ? { pinned: false } : {}),
    }
    if (Object.keys(patchFields).length === 0) {
      throw new Error('请至少提供一个要修改的字段')
    }
    const payload = {
      ...patchFields,
      ...(sessionId ? { sessionId } : {}),
      ...(flags.bot ? { botId: String(flags.bot) } : {}),
    }
    printJson(
      await apiRequest(
        endpoint,
        'PUT',
        `/memory/${encodeURIComponent(memoryId)}`,
        payload,
        hostOpHeaders(),
      ),
    )
    return
  }

  if (sub === 'forget' || sub === 'archive' || sub === 'delete') {
    const memoryId = positionals[2]
    if (!memoryId) throw new Error('用法：workmate memory forget|delete <memoryId> [--reason <原因>] [--hard]')
    const hard = sub === 'delete' && Boolean(flags.hard)
    const params = new URLSearchParams()
    if (sessionId) params.set('sessionId', sessionId)
    if (flags.bot) params.set('botId', String(flags.bot))
    if (hard) params.set('hard', '1')
    else if (flags.reason) params.set('reason', String(flags.reason))
    const qs = params.toString()
    printJson(
      await apiRequest(
        endpoint,
        'DELETE',
        `/memory/${encodeURIComponent(memoryId)}${qs ? `?${qs}` : ''}`,
        undefined,
        hard ? adminHeaders() : hostOpHeaders(),
        { retryOnReload: false },
      ),
    )
    return
  }

  throw new Error(
    `未知的 memory 子命令 "${sub}"（支持 list | search | get | facets | upsert | update | supersede | verify | forget | delete）`,
  )
}
