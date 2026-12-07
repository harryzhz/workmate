import { parseIntOption } from './cli-utils.mjs'

const IDENTITY_HELP = `用法：workmate identity <子命令> [选项]

子命令：
  status                                               查看成员身份沙箱开关、shims 目录与工具清单
  enable | disable                                     开启或关闭成员身份沙箱（自动同步 shims）
  config [--split-batch on|off] [--allow-service on|off] [--service-union-id <unionId|slug|none>]
                                                       修改全局沙箱策略
  me                                                   查看当前执行会话解析到的成员身份（Agent 会话内）
  tool list                                            列出已配置的身份隔离工具
  tool upsert --name <命令名> --mode <isolated-home|profile-env|token-exchange|lark-cli|git|gh|plugin> [选项]
                                                       新增或更新隔离工具适配器并立即同步 shims
    常用选项：
      --plugin <文件名或路径>                            plugin 模式：位于 <workmateHome>/identity-plugins/ 内的可执行插件
      --plugin-args <a,b,c>                              plugin 模式：固定前置参数（逗号分隔）
      --plugin-timeout <毫秒>                            plugin 模式：单次调用超时（1000..120000，默认 25000）
      --plugin-config <JSON>                             plugin 模式：透传给插件的非敏感 JSON 配置对象
      --depends-on <tool1,tool2>                         声明上游依赖工具（逗号分隔，用于联动校验与 depEnvs 注入）
      --profile-env <ENV_KEY> [--profile-prefix <前缀>]  profile-env 模式：注入成员 profile 环境变量
      --target-env <ENV_KEY>                             token-exchange 模式：注入换票目标环境变量
      --exchange-source-tool <工具名>                    token-exchange 模式：复用另一工具的沙箱环境
      --exchange-command <命令>                          token-exchange 模式：换票命令（默认同 source-tool）
      --exchange-args <a,b,c>                            token-exchange 模式：换票参数（逗号分隔）
      --exchange-json-path <path>                        token-exchange 模式：从 JSON 输出提取字段路径
      --exchange-ttl <秒>                                token-exchange 内存缓存 TTL（默认 600）
      --isolate-home on|off                              是否同时隔离 HOME 与 XDG_* 目录
      --require-auth on|off                              是否强制校验成员已授权（默认 git 为 off，其余为 on）
      --env KEY=VALUE                                    附加静态环境变量（可重复传参，支持 \${SANDBOX_HOME} 等占位符）
      --strip-env KEY                                    执行前清除的宿主机环境变量（可重复传参）
      --prepend-args <a,b>                               前置追加的 CLI 参数（逗号分隔）
      --auth-begin-args <a,b>                            远程非阻塞授权启动参数（逗号分隔）
      --auth-complete-args <a,b>                         远程授权收尾参数（支持 \${TOKEN} / \${DEVICE_CODE}）
      --auth-status-args <a,b>                           授权状态校验参数（exit 0 视为有效）
      --credential-helper <命令>                         git 模式：沙箱 gitconfig credential.helper
      --service-env KEY=VALUE                            非真人轮次显式服务身份环境变量覆盖（可重复传参）
      --disabled                                         保存为停用状态
  tool remove <工具名>                                 删除隔离工具配置并清理对应 shim
  plugin list                                          列出 <workmateHome>/identity-plugins/ 中发现的插件与权限状态
  plugin inspect <插件名或路径> [--tool <名>] [--plugin-args <a,b>] [--plugin-config <JSON>] [--plugin-timeout <ms>]
                                                       校验插件安全性并调用 manifest 探测能力声明
  member list                                          列出所有已建档成员及其沙箱与工具授权状态
  member upsert --union-id <unionId> [--slug <slug>] [--name <姓名>] [--git-name <名>] [--git-email <邮箱>] [--status active|disabled]
                                                       创建或更新成员身份沙箱档案
  member git-rule list --member <unionId|slug>         查看成员的按仓库/远程 Git 身份覆盖规则
  member git-rule set --member <unionId|slug> --id <规则名> (--dir <目录> | --remote <URL模式>) [--git-name <名>] [--git-email <邮箱>] [--credential-helper <命令>]
                                                       新增或更新成员的按仓库/远程 Git 身份覆盖规则
  member git-rule remove --member <unionId|slug> --id <规则名>
                                                       删除成员的指定 Git 覆盖规则
  member reset <unionId|slug> [--tool <工具名>]        清空成员全部或单个工具的沙箱凭证与授权记录
  auth begin --member <unionId|slug> [--tool <工具名>|--all] [--bot <botId>] [--force]
                                                       为指定成员发起单个或全部非阻塞远程授权
  auth complete --member <unionId|slug> [--tool <工具名>|--all] [--token <codeOrToken>]
                                                       完成指定成员单个或全部挂起授权（自动校验联动工具）
  auth verify --member <unionId|slug> [--tool <工具名>|--all]
                                                       在线校验成员单个或全部工具授权有效性
  auth grant --member <unionId|slug> --tool <工具名> [--account <标识>]
                                                       管理员手动标记该工具已授权
  audit [--member <unionId>] [--tool <工具名>] [--outcome <allowed|denied|auth_required|error>] [--limit 50]
                                                       查看成员身份解析与授权审计日志
`

function parseBoolFlag(raw, flagName) {
  if (raw === undefined || raw === null || raw === '') return undefined
  if (typeof raw === 'boolean') return raw
  const normalized = String(raw).trim().toLowerCase()
  if (normalized === 'on' || normalized === 'true' || normalized === '1') return true
  if (normalized === 'off' || normalized === 'false' || normalized === '0') return false
  throw new Error(`--${flagName} 仅支持 on | off | true | false`)
}

function parseCsvArray(raw) {
  if (raw === undefined || raw === null || raw === false) return undefined
  if (Array.isArray(raw)) {
    return raw.flatMap((entry) => String(entry).split(',')).map((s) => s.trim()).filter(Boolean)
  }
  const str = String(raw).trim()
  if (!str) return []
  return str.split(',').map((s) => s.trim()).filter(Boolean)
}

function parseKeyValuePairs(raw, flagName) {
  if (raw === undefined || raw === null || raw === false) return undefined
  const entries = Array.isArray(raw) ? raw : [raw]
  const out = {}
  for (const item of entries) {
    const str = String(item)
    const idx = str.indexOf('=')
    if (idx <= 0) {
      throw new Error(`--${flagName} 需要 KEY=VALUE 格式，收到 "${str}"`)
    }
    out[str.slice(0, idx).trim()] = str.slice(idx + 1)
  }
  return out
}

function parseMultiString(raw) {
  if (raw === undefined || raw === null || raw === false) return undefined
  const list = Array.isArray(raw) ? raw : [raw]
  return list
    .flatMap((item) => String(item).split(','))
    .map((s) => s.trim())
    .filter(Boolean)
}

export async function handleIdentityCommand({
  endpoint,
  positionals,
  flags,
  apiRequest,
  adminHeaders,
  printJson,
}) {
  const sub = positionals[1] || 'status'
  if (sub === 'help' || flags.help) {
    process.stdout.write(IDENTITY_HELP)
    return
  }

  if (sub === 'status') {
    printJson(await apiRequest(endpoint, 'GET', '/identity/config', undefined, adminHeaders()))
    return
  }

  if (sub === 'me') {
    printJson(await apiRequest(endpoint, 'GET', '/agent/identity/me'))
    return
  }

  if (sub === 'enable' || sub === 'disable') {
    printJson(
      await apiRequest(
        endpoint,
        'PUT',
        '/identity/config',
        { enabled: sub === 'enable' },
        adminHeaders(),
        { retryOnReload: false },
      ),
    )
    return
  }

  if (sub === 'config') {
    const body = {}
    const splitBatch = parseBoolFlag(flags['split-batch'], 'split-batch')
    if (splitBatch !== undefined) body.splitBatchBySender = splitBatch
    const allowService = parseBoolFlag(flags['allow-service'], 'allow-service')
    if (allowService !== undefined) body.allowNonHumanServiceIdentity = allowService
    if (flags['service-union-id'] !== undefined) {
      const raw = typeof flags['service-union-id'] === 'string' ? flags['service-union-id'].trim() : ''
      body.serviceIdentityUnionId = !raw || raw.toLowerCase() === 'none' ? '' : raw
    }
    const enabled = parseBoolFlag(flags.enabled, 'enabled')
    if (enabled !== undefined) body.enabled = enabled
    printJson(
      await apiRequest(endpoint, 'PUT', '/identity/config', body, adminHeaders(), {
        retryOnReload: false,
      }),
    )
    return
  }

  if (sub === 'tool') {
    const action = positionals[2] || 'list'
    if (action === 'list') {
      const res = await apiRequest(endpoint, 'GET', '/identity/config', undefined, adminHeaders())
      printJson({ ok: true, enabled: res.config?.enabled, tools: res.config?.tools ?? [] })
      return
    }
    if (action === 'remove') {
      const name = String(positionals[3] || flags.name || '').trim()
      if (!name) throw new Error('用法：workmate identity tool remove <工具名>')
      printJson(
        await apiRequest(
          endpoint,
          'DELETE',
          `/identity/tools/${encodeURIComponent(name)}`,
          undefined,
          adminHeaders(),
          { retryOnReload: false },
        ),
      )
      return
    }
    if (action === 'upsert') {
      const name = String(flags.name || positionals[3] || '').trim()
      const mode = String(flags.mode || '').trim()
      if (!name || !mode) {
        throw new Error(
          '用法：workmate identity tool upsert --name <命令名> --mode <isolated-home|profile-env|token-exchange|lark-cli|git|gh|plugin> [选项]',
        )
      }
      const payload = {
        name,
        mode,
        enabled: flags.disabled ? false : true,
      }
      if (typeof flags.description === 'string') payload.description = flags.description
      const isolateHome = parseBoolFlag(flags['isolate-home'], 'isolate-home')
      if (isolateHome !== undefined) payload.isolateHome = isolateHome
      const requireAuth = parseBoolFlag(flags['require-auth'], 'require-auth')
      if (requireAuth !== undefined) payload.requireAuth = requireAuth
      if (typeof flags['profile-env'] === 'string') payload.profileEnvKey = flags['profile-env'].trim()
      if (typeof flags['profile-prefix'] === 'string') payload.profilePrefix = flags['profile-prefix']
      if (typeof flags['target-env'] === 'string') payload.targetEnvKey = flags['target-env'].trim()
      if (typeof flags['exchange-source-tool'] === 'string') {
        payload.exchangeSourceTool = flags['exchange-source-tool'].trim()
      }
      if (typeof flags['exchange-command'] === 'string') {
        payload.exchangeCommand = flags['exchange-command'].trim()
      }
      const exchangeArgs = parseCsvArray(flags['exchange-args'])
      if (exchangeArgs) payload.exchangeArgs = exchangeArgs
      if (typeof flags['exchange-json-path'] === 'string') {
        payload.exchangeJsonPath = flags['exchange-json-path'].trim()
      }
      const ttl = parseIntOption(flags['exchange-ttl'], 'exchange-ttl', { min: 30, max: 86_400 })
      if (ttl !== undefined) payload.exchangeCacheTtlSec = ttl
      const extraEnv = parseKeyValuePairs(flags.env, 'env')
      if (extraEnv) payload.extraEnv = extraEnv
      const stripEnvKeys = parseMultiString(flags['strip-env'])
      if (stripEnvKeys) payload.stripEnvKeys = stripEnvKeys
      const prependArgs = parseCsvArray(flags['prepend-args'])
      if (prependArgs) payload.prependArgs = prependArgs
      const authBeginArgs = parseCsvArray(flags['auth-begin-args'])
      if (authBeginArgs) payload.authBeginArgs = authBeginArgs
      const authCompleteArgs = parseCsvArray(flags['auth-complete-args'])
      if (authCompleteArgs) payload.authCompleteArgs = authCompleteArgs
      const authStatusArgs = parseCsvArray(flags['auth-status-args'])
      if (authStatusArgs) payload.authStatusArgs = authStatusArgs
      if (typeof flags['credential-helper'] === 'string') {
        payload.credentialHelperCommand = flags['credential-helper'].trim()
      }
      if (typeof flags.plugin === 'string' && flags.plugin.trim()) {
        payload.plugin = flags.plugin.trim()
      }
      const pluginArgs = parseCsvArray(flags['plugin-args'])
      if (pluginArgs) payload.pluginArgs = pluginArgs
      const pluginTimeoutMs = parseIntOption(flags['plugin-timeout'], 'plugin-timeout', {
        min: 1_000,
        max: 120_000,
      })
      if (pluginTimeoutMs !== undefined) payload.pluginTimeoutMs = pluginTimeoutMs
      if (typeof flags['plugin-config'] === 'string' && flags['plugin-config'].trim()) {
        let parsedConfig
        try {
          parsedConfig = JSON.parse(flags['plugin-config'])
        } catch (err) {
          throw new Error(`--plugin-config 不是合法 JSON：${err instanceof Error ? err.message : String(err)}`)
        }
        if (!parsedConfig || typeof parsedConfig !== 'object' || Array.isArray(parsedConfig)) {
          throw new Error('--plugin-config 必须是 JSON 对象')
        }
        payload.pluginConfig = parsedConfig
      }
      const dependsOn = parseMultiString(flags['depends-on'])
      if (dependsOn) payload.dependsOn = dependsOn
      const serviceEnv = parseKeyValuePairs(flags['service-env'], 'service-env')
      if (serviceEnv) payload.serviceIdentityOverride = serviceEnv

      printJson(
        await apiRequest(endpoint, 'POST', '/identity/tools', payload, adminHeaders(), {
          retryOnReload: false,
        }),
      )
      return
    }
    throw new Error(`未知 identity tool 子命令 "${action}"（支持 list | upsert | remove）`)
  }

  if (sub === 'plugin') {
    const action = positionals[2] || 'list'
    if (action === 'list') {
      printJson(await apiRequest(endpoint, 'GET', '/identity/plugins', undefined, adminHeaders()))
      return
    }
    if (action === 'inspect') {
      const plugin = String(positionals[3] || flags.plugin || '').trim()
      if (!plugin) {
        throw new Error('用法：workmate identity plugin inspect <插件名或路径> [--tool <名>]')
      }
      const body = { plugin }
      if (typeof flags.tool === 'string' && flags.tool.trim()) body.toolName = flags.tool.trim()
      const pluginArgs = parseCsvArray(flags['plugin-args'])
      if (pluginArgs) body.pluginArgs = pluginArgs
      const pluginTimeoutMs = parseIntOption(flags['plugin-timeout'], 'plugin-timeout', {
        min: 1_000,
        max: 120_000,
      })
      if (pluginTimeoutMs !== undefined) body.pluginTimeoutMs = pluginTimeoutMs
      if (typeof flags['plugin-config'] === 'string' && flags['plugin-config'].trim()) {
        let parsedConfig
        try {
          parsedConfig = JSON.parse(flags['plugin-config'])
        } catch (err) {
          throw new Error(`--plugin-config 不是合法 JSON：${err instanceof Error ? err.message : String(err)}`)
        }
        if (!parsedConfig || typeof parsedConfig !== 'object' || Array.isArray(parsedConfig)) {
          throw new Error('--plugin-config 必须是 JSON 对象')
        }
        body.pluginConfig = parsedConfig
      }
      printJson(
        await apiRequest(endpoint, 'POST', '/identity/plugins/inspect', body, adminHeaders()),
      )
      return
    }
    throw new Error(`未知 identity plugin 子命令 "${action}"（支持 list | inspect）`)
  }

  if (sub === 'member') {
    const action = positionals[2] || 'list'
    if (action === 'list') {
      printJson(await apiRequest(endpoint, 'GET', '/identity/members', undefined, adminHeaders()))
      return
    }
    if (action === 'upsert') {
      const unionId = String(flags['union-id'] || positionals[3] || '').trim()
      if (!unionId) {
        throw new Error('用法：workmate identity member upsert --union-id <unionId> [--slug <slug>] [--name <姓名>]')
      }
      const body = {}
      if (typeof flags.slug === 'string') body.slug = flags.slug
      if (typeof flags.name === 'string') body.displayName = flags.name
      if (typeof flags['git-name'] === 'string') body.gitName = flags['git-name']
      if (typeof flags['git-email'] === 'string') body.gitEmail = flags['git-email']
      if (typeof flags.status === 'string') body.status = flags.status
      printJson(
        await apiRequest(
          endpoint,
          'PUT',
          `/identity/members/${encodeURIComponent(unionId)}`,
          body,
          adminHeaders(),
          { retryOnReload: false },
        ),
      )
      return
    }
    if (action === 'git-rule') {
      const ruleAction = positionals[3] || 'list'
      const member = String(flags.member || positionals[4] || '').trim()
      if (!member) {
        throw new Error(
          '用法：workmate identity member git-rule <list|set|remove> --member <unionId|slug> ...',
        )
      }
      if (ruleAction === 'list') {
        const res = await apiRequest(endpoint, 'GET', '/identity/members', undefined, adminHeaders())
        const found = (res.members || []).find((m) => m.unionId === member || m.slug === member)
        if (!found) throw new Error(`未找到成员 "${member}"`)
        printJson({
          ok: true,
          unionId: found.unionId,
          slug: found.slug,
          gitName: found.gitName || null,
          gitEmail: found.gitEmail || null,
          gitRules: found.gitRules || [],
        })
        return
      }
      if (ruleAction === 'set') {
        const id = String(flags.id || '').trim()
        const dir = typeof flags.dir === 'string' ? flags.dir.trim() : ''
        const remote = typeof flags.remote === 'string' ? flags.remote.trim() : ''
        if (!id || (!dir && !remote) || (dir && remote)) {
          throw new Error(
            '用法：workmate identity member git-rule set --member <unionId|slug> --id <规则名> (--dir <目录> | --remote <URL模式>) [--git-name <名>] [--git-email <邮箱>] [--credential-helper <命令>]',
          )
        }
        const body = {
          id,
          matchType: dir ? 'gitdir' : 'remote',
          pattern: dir || remote,
          ...(typeof flags['git-name'] === 'string' && flags['git-name'].trim()
            ? { gitName: flags['git-name'].trim() }
            : {}),
          ...(typeof flags['git-email'] === 'string' && flags['git-email'].trim()
            ? { gitEmail: flags['git-email'].trim() }
            : {}),
          ...(typeof flags['credential-helper'] === 'string' && flags['credential-helper'].trim()
            ? { credentialHelperCommand: flags['credential-helper'].trim() }
            : {}),
        }
        printJson(
          await apiRequest(
            endpoint,
            'PUT',
            `/identity/members/${encodeURIComponent(member)}/git-rules`,
            body,
            adminHeaders(),
            { retryOnReload: false },
          ),
        )
        return
      }
      if (ruleAction === 'remove' || ruleAction === 'rm' || ruleAction === 'delete') {
        const id = String(flags.id || positionals[4] || '').trim()
        if (!id) {
          throw new Error(
            '用法：workmate identity member git-rule remove --member <unionId|slug> --id <规则名>',
          )
        }
        printJson(
          await apiRequest(
            endpoint,
            'DELETE',
            `/identity/members/${encodeURIComponent(member)}/git-rules/${encodeURIComponent(id)}`,
            undefined,
            adminHeaders(),
            { retryOnReload: false },
          ),
        )
        return
      }
      throw new Error(`未知 git-rule 子命令 "${ruleAction}"（支持 list | set | remove）`)
    }
    if (action === 'reset') {
      const target = String(positionals[3] || flags.member || '').trim()
      if (!target) throw new Error('用法：workmate identity member reset <unionId|slug> [--tool <工具名>]')
      const body = typeof flags.tool === 'string' && flags.tool.trim() ? { toolName: flags.tool.trim() } : {}
      printJson(
        await apiRequest(
          endpoint,
          'POST',
          `/identity/members/${encodeURIComponent(target)}/reset`,
          body,
          adminHeaders(),
          { retryOnReload: false },
        ),
      )
      return
    }
    throw new Error(`未知 identity member 子命令 "${action}"（支持 list | upsert | reset）`)
  }

  if (sub === 'auth') {
    const action = positionals[2]
    const member = String(flags.member || positionals[3] || '').trim()
    const toolName = String(flags.tool || positionals[4] || '').trim()
    const isAll = Boolean(flags.all) || !toolName || toolName.toLowerCase() === 'all'
    if (!action || !member) {
      throw new Error(
        '用法：workmate identity auth <begin|complete|verify|grant> --member <unionId|slug> [--tool <工具名>|--all]',
      )
    }
    const basePath = `/identity/members/${encodeURIComponent(member)}/auth`
    if (action === 'begin') {
      printJson(
        await apiRequest(
          endpoint,
          'POST',
          `${basePath}/begin`,
          {
            ...(isAll ? { all: true } : { toolName }),
            ...(typeof flags.name === 'string' ? { displayName: flags.name } : {}),
            ...(typeof flags.bot === 'string' ? { botId: flags.bot.trim() } : {}),
            ...(flags.force ? { force: true } : {}),
          },
          adminHeaders(),
          { retryOnReload: false },
        ),
      )
      return
    }
    if (action === 'complete') {
      printJson(
        await apiRequest(
          endpoint,
          'POST',
          `${basePath}/complete`,
          {
            ...(isAll ? { all: true } : { toolName }),
            ...(typeof flags.token === 'string' ? { token: flags.token } : {}),
          },
          adminHeaders(),
          { retryOnReload: false },
        ),
      )
      return
    }
    if (action === 'verify') {
      printJson(
        await apiRequest(
          endpoint,
          'POST',
          `${basePath}/verify`,
          isAll ? { all: true } : { toolName },
          adminHeaders(),
          { retryOnReload: false },
        ),
      )
      return
    }
    if (action === 'grant') {
      if (!toolName || toolName.toLowerCase() === 'all') {
        throw new Error('用法：workmate identity auth grant --member <unionId|slug> --tool <工具名> [--account <标识>]')
      }
      printJson(
        await apiRequest(
          endpoint,
          'POST',
          `${basePath}/grant`,
          { toolName, ...(typeof flags.account === 'string' ? { accountLabel: flags.account } : {}) },
          adminHeaders(),
          { retryOnReload: false },
        ),
      )
      return
    }
    throw new Error(`未知 identity auth 子命令 "${action}"（支持 begin | complete | verify | grant）`)
  }

  if (sub === 'audit') {
    const params = new URLSearchParams()
    if (typeof flags.member === 'string' && flags.member.trim()) params.set('unionId', flags.member.trim())
    if (typeof flags.tool === 'string' && flags.tool.trim()) params.set('toolName', flags.tool.trim())
    if (typeof flags.outcome === 'string' && flags.outcome.trim()) params.set('outcome', flags.outcome.trim())
    const limit = parseIntOption(flags.limit, 'limit', { min: 1, max: 200 })
    if (limit !== undefined) params.set('limit', String(limit))
    const qs = params.toString()
    printJson(
      await apiRequest(
        endpoint,
        'GET',
        `/identity/audit${qs ? `?${qs}` : ''}`,
        undefined,
        adminHeaders(),
      ),
    )
    return
  }

  throw new Error(`未知 identity 子命令 "${sub}"，请运行 workmate identity help 查看用法`)
}
