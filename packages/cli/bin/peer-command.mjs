import { readFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'

function toArray(value) {
  if (value === undefined || value === null) return []
  return Array.isArray(value) ? value : [value]
}

function collectArtifacts(flags) {
  const artifacts = []
  const pushList = (kind, raw) => {
    for (const item of toArray(raw)) {
      const value = String(item).trim()
      if (!value) continue
      const sep = value.indexOf('::')
      if (sep > 0 && !value.slice(0, sep).includes('://')) {
        artifacts.push({
          kind,
          label: value.slice(0, sep).trim(),
          value: value.slice(sep + 2).trim(),
        })
      } else {
        artifacts.push({ kind, value })
      }
    }
  }
  pushList('doc', flags.doc)
  pushList('pr', flags.pr)
  pushList('branch', flags.branch)
  pushList('issue', flags.issue)
  pushList('url', flags.ref)
  return artifacts
}

export async function handlePeerCommand({
  endpoint,
  positionals,
  flags,
  sessionId,
  apiRequest,
  printJson,
  readPipedStdin,
}) {
  const sub = positionals[1]

  if (!sub || sub === 'help') {
    throw new Error(
      [
        '用法：',
        '  workmate peer list [--bot <botId>] [--chat <chatId>] [--session <id>]',
        '  workmate peer handoff --to <伙伴名|botId|openId> --summary "<结论>" [--doc <URL>] [--pr <URL>] [--branch <分支>] [--issue <工单>] [--ref <URL>] [--file <路径>] [--immediate]',
      ].join('\n'),
    )
  }

  if (sub === 'list') {
    const params = new URLSearchParams()
    if (sessionId) params.set('sessionId', sessionId)
    if (flags.bot) params.set('botId', String(flags.bot))
    if (flags.chat) params.set('chatId', String(flags.chat))
    const qs = params.toString()
    printJson(await apiRequest(endpoint, 'GET', `/agent/peer/list${qs ? `?${qs}` : ''}`))
    return
  }

  if (sub === 'handoff') {
    const to = String(flags.to ?? positionals[2] ?? '').trim()
    if (!to) {
      throw new Error(
        '用法：workmate peer handoff --to <伙伴名|botId|openId> --summary "<核心结论>" [--doc <URL>] [--pr <URL>] [--branch <分支>] [--file <路径>]',
      )
    }
    let summary = ''
    if (flags['summary-file']) {
      summary = readFileSync(resolve(String(flags['summary-file'])), 'utf8').trim()
    } else if (flags.summary !== undefined) {
      summary = String(flags.summary).trim()
    } else if (positionals.length > 3) {
      summary = positionals.slice(3).join(' ').trim()
    } else {
      summary = (await readPipedStdin()).trim()
    }
    if (!summary) {
      throw new Error('交棒摘要不能为空，请通过 --summary "<结论>" 或 --summary-file <路径> 提供')
    }

    const artifacts = collectArtifacts(flags)
    const files = toArray(flags.file).map((p) => {
      const abs = resolve(String(p))
      return {
        fileName: basename(abs),
        dataBase64: readFileSync(abs).toString('base64'),
      }
    })

    const payload = {
      ...(sessionId ? { sessionId } : {}),
      ...(flags.bot ? { botId: String(flags.bot) } : {}),
      ...(flags.chat ? { chatId: String(flags.chat) } : {}),
      to,
      summary,
      ...(artifacts.length > 0 ? { artifacts } : {}),
      ...(files.length > 0 ? { files } : {}),
      ...(flags.immediate ? { immediate: true } : {}),
    }

    const data = await apiRequest(
      endpoint,
      'POST',
      '/agent/peer/handoff',
      payload,
      undefined,
      { retryOnReload: false },
    )
    printJson(data)
    return
  }

  if (sub === 'ask') {
    throw new Error(
      '同机后台静默委派（workmate peer ask）将在本机直通总线（LocalBus）阶段启用；公开协作交棒请使用 `workmate peer handoff --to <伙伴> --summary "<结论>"`。',
    )
  }

  throw new Error(`未知 peer 子命令 "${sub}"，支持：list | handoff`)
}
