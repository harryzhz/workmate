const FS_HELP = `用法：workmate fs <子命令> [选项]

子命令：
  ls [path]                                  浏览宿主机本地目录列表（默认工作区/主目录）
  mkdir --parent <dir> --name <name>         在指定宿主机父目录下新建子目录
`

export async function handleFsCommand({
  endpoint,
  positionals,
  flags,
  apiRequest,
  adminHeaders,
  printJson,
}) {
  const sub = positionals[1] || 'ls'

  if (sub === 'help' || flags.help) {
    process.stdout.write(FS_HELP)
    return
  }

  if (sub === 'ls' || sub === 'list') {
    const rawPath = String(flags.path ?? positionals[2] ?? '').trim()
    const qs = rawPath ? `?path=${encodeURIComponent(rawPath)}` : ''
    printJson(
      await apiRequest(endpoint, 'GET', `/fs/dirs${qs}`, undefined, adminHeaders(), {
        retryOnReload: false,
      }),
    )
    return
  }

  if (sub === 'mkdir') {
    const parentPath = String(flags.parent ?? positionals[2] ?? '').trim()
    const name = String(flags.name ?? positionals[3] ?? '').trim()
    if (!parentPath || !name) {
      throw new Error('用法：workmate fs mkdir --parent <dir> --name <name>')
    }
    printJson(
      await apiRequest(
        endpoint,
        'POST',
        '/fs/dirs',
        { parentPath, name },
        adminHeaders(),
        { retryOnReload: false },
      ),
    )
    return
  }

  throw new Error(`未知 fs 子命令 "${sub}"（支持 ls | mkdir | help）`)
}
