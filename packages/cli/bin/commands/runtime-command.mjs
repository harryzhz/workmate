import {
  deepMergePatch,
  parseCsvList,
  parseIntOption,
  parseTriBool,
  readJsonPatchFromFlags,
  toArray,
} from './cli-utils.mjs'

const RUNTIME_HELP = `用法：workmate runtime <子命令> [选项]

子命令：
  list                                                     列出可用运行时、暴露预设与并发配置
  models [--runtime <id>] [--profile <id>] [--refresh]     列出可用模型与思考强度
  concurrency set --runtime <id> [--profile <id>] --max <0-32|default>  设置运行时并发上限
  profile list [--runtime <id>]                            列出自定义外部运行时启动配置
  profile create --runtime <id> --name <名> [选项]         新建运行时启动配置
  profile update <runtimeId> <profileId> [选项]            更新运行时启动配置
  profile delete <runtimeId> <profileId>                   删除运行时启动配置（会话内需审批确认）
  profile probe <runtimeId> [profileId]                    探测该启动配置的可用模型列表
`

function parseEnvEntries(rawList) {
  const entries = toArray(rawList)
  if (entries.length === 0) return undefined
  const env = {}
  for (const item of entries) {
    const str = String(item)
    const idx = str.indexOf('=')
    if (idx <= 0) {
      throw new Error(`--env 格式应为 KEY=VALUE，收到：${str}`)
    }
    env[str.slice(0, idx).trim()] = str.slice(idx + 1)
  }
  return env
}

function buildProfilePatchFromFlags(flags) {
  const patch = {}
  if (flags.id !== undefined) patch.id = String(flags.id).trim()
  if (flags.name !== undefined) patch.name = String(flags.name).trim()
  if (flags.desc !== undefined) patch.description = String(flags.desc)
  if (flags['cli-profile'] !== undefined) patch.cliProfile = String(flags['cli-profile']).trim()
  if (flags['config-file'] !== undefined) patch.configFile = String(flags['config-file']).trim()
  const env = parseEnvEntries(flags.env)
  if (env) patch.env = env
  if (flags['remove-env'] !== undefined) patch.removeEnvKeys = parseCsvList(flags['remove-env'])
  if (flags.args !== undefined) patch.args = parseCsvList(flags.args)
  if (flags['args-mode'] !== undefined) patch.argsMode = String(flags['args-mode']).trim()
  if (flags['auth-method'] !== undefined) patch.authMethodId = String(flags['auth-method']).trim()
  if (flags.model !== undefined) patch.defaultModel = String(flags.model).trim()
  if (flags.effort !== undefined) patch.defaultReasoningEffort = String(flags.effort).trim()
  const expose = parseTriBool(flags, 'expose-preset', 'no-expose-preset')
  if (expose !== undefined) patch.exposeAsPreset = expose
  return patch
}

export async function handleRuntimeCommand({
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
    process.stdout.write(RUNTIME_HELP)
    return
  }

  if (sub === 'list') {
    printJson(await apiRequest(endpoint, 'GET', '/runtimes'))
    return
  }

  if (sub === 'models') {
    const params = new URLSearchParams()
    if (flags.runtime) params.set('runtimeId', String(flags.runtime).trim())
    if (flags.profile) params.set('profileId', String(flags.profile).trim())
    if (flags.refresh) params.set('refresh', '1')
    const qs = params.toString()
    printJson(await apiRequest(endpoint, 'GET', `/models${qs ? `?${qs}` : ''}`))
    return
  }

  if (sub === 'concurrency') {
    const action = positionals[2] || 'set'
    if (action !== 'set') {
      throw new Error(
        '用法：workmate runtime concurrency set --runtime <id> [--profile <id>] --max <0-32|default>',
      )
    }
    const runtimeId = String(flags.runtime || positionals[3] || '').trim()
    const rawMax = flags.max !== undefined ? String(flags.max).trim() : ''
    if (!runtimeId || !rawMax) {
      throw new Error(
        '用法：workmate runtime concurrency set --runtime <id> [--profile <id>] --max <0-32|default>',
      )
    }
    const maxConcurrent =
      rawMax === 'default' || rawMax === 'null' || rawMax === 'inherit'
        ? null
        : parseIntOption(rawMax, 'max', { min: 0, max: 32 })
    const body = {
      runtimeId,
      ...(flags.profile ? { profileId: String(flags.profile).trim() } : {}),
      maxConcurrent,
    }
    printJson(
      await apiRequest(endpoint, 'PUT', '/runtimes/concurrency', body, adminHeaders(), {
        retryOnReload: false,
      }),
    )
    return
  }

  if (sub === 'profile') {
    const action = positionals[2] || 'list'
    if (action === 'list') {
      const qs = flags.runtime ? `?runtimeId=${encodeURIComponent(String(flags.runtime).trim())}` : ''
      printJson(
        await apiRequest(endpoint, 'GET', `/runtime-profiles${qs}`, undefined, adminHeaders()),
      )
      return
    }
    if (action === 'create') {
      const runtimeId = String(flags.runtime || positionals[3] || '').trim()
      const jsonPatch = (await readJsonPatchFromFlags(flags, readPipedStdin)) ?? {}
      const flagPatch = buildProfilePatchFromFlags(flags)
      const payload = deepMergePatch(jsonPatch, flagPatch)
      if (runtimeId) payload.runtimeId = runtimeId
      if (!payload.runtimeId || !payload.name) {
        throw new Error(
          '用法：workmate runtime profile create --runtime <id> --name <名称> [--env KEY=VAL ...] [--patch-json <JSON>]',
        )
      }
      if (flags['dry-run']) {
        printJson({ ok: true, dryRun: true, payload })
        return
      }
      printJson(
        await apiRequest(endpoint, 'POST', '/runtime-profiles', payload, adminHeaders(), {
          retryOnReload: false,
        }),
      )
      return
    }
    if (action === 'update') {
      const runtimeId = String(positionals[3] || flags.runtime || '').trim()
      const profileId = String(positionals[4] || flags.profile || '').trim()
      if (!runtimeId || !profileId) {
        throw new Error(
          '用法：workmate runtime profile update <runtimeId> <profileId> [--name <名>] [--patch-json <JSON>]',
        )
      }
      const listed = await apiRequest(
        endpoint,
        'GET',
        `/runtime-profiles?runtimeId=${encodeURIComponent(runtimeId)}`,
        undefined,
        adminHeaders(),
      )
      const existing = (listed.profiles || []).find((p) => p.id === profileId)
      const jsonPatch = (await readJsonPatchFromFlags(flags, readPipedStdin)) ?? {}
      const flagPatch = buildProfilePatchFromFlags(flags)
      const sanitizedExisting = existing ? { ...existing } : {}
      delete sanitizedExisting.hasSecret
      if (sanitizedExisting.env && typeof sanitizedExisting.env === 'object') {
        const unmaskedEnv = {}
        let sawMaskedEntry = false
        for (const [k, v] of Object.entries(sanitizedExisting.env)) {
          if (v === '***') {
            sawMaskedEntry = true
          } else {
            unmaskedEnv[k] = v
          }
        }
        const userTouchedEnv =
          (jsonPatch.env && typeof jsonPatch.env === 'object') ||
          (flagPatch.env && typeof flagPatch.env === 'object')
        if (Object.keys(unmaskedEnv).length > 0) {
          sanitizedExisting.env = unmaskedEnv
        } else if (sawMaskedEntry || !userTouchedEnv) {
          delete sanitizedExisting.env
        }
      }
      const payload = deepMergePatch(deepMergePatch(sanitizedExisting, jsonPatch), flagPatch)
      payload.id = profileId
      payload.runtimeId = runtimeId
      if (flags['dry-run']) {
        printJson({ ok: true, dryRun: true, payload })
        return
      }
      printJson(
        await apiRequest(
          endpoint,
          'PUT',
          `/runtime-profiles/${encodeURIComponent(runtimeId)}/${encodeURIComponent(profileId)}`,
          payload,
          adminHeaders(),
          { retryOnReload: false },
        ),
      )
      return
    }
    if (action === 'delete') {
      const runtimeId = String(positionals[3] || flags.runtime || '').trim()
      const profileId = String(positionals[4] || flags.profile || '').trim()
      if (!runtimeId || !profileId) {
        throw new Error('用法：workmate runtime profile delete <runtimeId> <profileId>')
      }
      printJson(
        await apiRequest(
          endpoint,
          'DELETE',
          `/runtime-profiles/${encodeURIComponent(runtimeId)}/${encodeURIComponent(profileId)}`,
          undefined,
          adminHeaders(),
          { retryOnReload: false },
        ),
      )
      return
    }
    if (action === 'probe') {
      const runtimeId = String(positionals[3] || flags.runtime || '').trim()
      const profileId = String(positionals[4] || flags.profile || '_default').trim()
      if (!runtimeId) {
        throw new Error('用法：workmate runtime profile probe <runtimeId> [profileId]')
      }
      printJson(
        await apiRequest(
          endpoint,
          'POST',
          `/runtime-profiles/${encodeURIComponent(runtimeId)}/${encodeURIComponent(profileId)}/probe`,
          undefined,
          adminHeaders(),
          { retryOnReload: false },
        ),
      )
      return
    }
    throw new Error(`未知 runtime profile 子命令 "${action}"（支持 list | create | update | delete | probe）`)
  }

  throw new Error(`未知 runtime 子命令 "${sub}"，运行 \`workmate runtime help\` 查看帮助`)
}
