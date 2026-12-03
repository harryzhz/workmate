import { existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  defaultSandboxCommandRunner,
  expandSandboxPlaceholders,
  type SandboxCommandRunner,
  type ToolAdapterEngine,
} from './tool-adapters.js'
import type {
  IdentitySandboxConfig,
  IdentityToolConfig,
  MemberIdentityRecord,
  MemberToolAuthMeta,
  MemberToolGrantRecord,
  SandboxPaths,
  ToolAuthBeginResult,
  ToolAuthVerifyResult,
} from './types.js'

const AUTH_COMMAND_TIMEOUT_MS = 30_000
const MAX_STORED_RAW_OUTPUT_CHARS = 1_200

export interface LarkAppBootstrapCredentials {
  readonly appId: string
  readonly appSecret: string
  readonly brand?: 'feishu' | 'lark'
}

export interface ParsedAuthChallenge {
  readonly verificationUrl?: string
  readonly userCode?: string
  readonly deviceCode?: string
  readonly completeToken?: string
  readonly expiresAtMs?: number
  readonly alreadyAuthorized?: boolean
  readonly accountLabel?: string
}

function readStringField(obj: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const val = obj[key]
    if (typeof val === 'string' && val.trim()) return val.trim()
  }
  return undefined
}

function readNumberField(obj: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const val = obj[key]
    if (typeof val === 'number' && Number.isFinite(val)) return val
  }
  return undefined
}

function tryParseJsonPayload(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trim()
  if (!trimmed) return undefined
  const candidates = [trimmed]
  const firstBrace = trimmed.indexOf('{')
  const lastBrace = trimmed.lastIndexOf('}')
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1))
  }
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      // Try next candidate.
    }
  }
  return undefined
}

export function parseAuthChallengeOutput(stdout: string, stderr = ''): ParsedAuthChallenge {
  const combined = `${stdout}\n${stderr}`.trim()
  const json = tryParseJsonPayload(stdout) ?? tryParseJsonPayload(combined)
  if (json) {
    const nested =
      json.data && typeof json.data === 'object' && !Array.isArray(json.data)
        ? (json.data as Record<string, unknown>)
        : json
    const verificationUrl = readStringField(nested, [
      'verification_uri_complete',
      'verification_url_complete',
      'verification_uri',
      'verification_url',
      'authorize_url',
      'auth_url',
      'login_url',
      'url',
    ])
    const userCode = readStringField(nested, ['user_code', 'userCode', 'code'])
    const deviceCode = readStringField(nested, ['device_code', 'deviceCode'])
    const completeToken = readStringField(nested, [
      'complete_token',
      'completeToken',
      'resume_token',
      'resumeToken',
      'challenge_id',
    ])
    const expiresInSec = readNumberField(nested, ['expires_in', 'expiresIn'])
    const expiresAtSecOrMs = readNumberField(nested, ['expires_at', 'expiresAt', 'expiresAtMs'])
    const expiresAtMs =
      expiresAtSecOrMs !== undefined
        ? expiresAtSecOrMs > 1e12
          ? expiresAtSecOrMs
          : expiresAtSecOrMs * 1000
        : expiresInSec !== undefined
          ? Date.now() + expiresInSec * 1000
          : undefined
    const statusStr = readStringField(nested, ['status', 'state'])?.toLowerCase()
    const alreadyAuthorized =
      nested.authenticated === true ||
      nested.authorized === true ||
      statusStr === 'authenticated' ||
      statusStr === 'authorized' ||
      statusStr === 'completed'
    const accountLabel = readStringField(nested, [
      'user',
      'username',
      'name',
      'email',
      'account',
      'identity',
    ])
    return {
      ...(verificationUrl ? { verificationUrl } : {}),
      ...(userCode ? { userCode } : {}),
      ...(deviceCode ? { deviceCode } : {}),
      ...(completeToken ? { completeToken } : {}),
      ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
      ...(alreadyAuthorized ? { alreadyAuthorized: true } : {}),
      ...(accountLabel ? { accountLabel } : {}),
    }
  }

  const urlMatch = /https?:\/\/[^\s"'<>()]+/i.exec(combined)
  const codeMatch =
    /(?:user[_\s-]?code|one-time code|verification code|code)\s*[:=]\s*([A-Za-z0-9_-]{4,32})/i.exec(
      combined,
    )
  return {
    ...(urlMatch?.[0] ? { verificationUrl: urlMatch[0] } : {}),
    ...(codeMatch?.[1] ? { userCode: codeMatch[1] } : {}),
  }
}

function defaultBeginArgs(tool: IdentityToolConfig): readonly string[] | undefined {
  if (tool.authBeginArgs && tool.authBeginArgs.length > 0) return tool.authBeginArgs
  if (tool.mode === 'lark-cli') {
    return ['auth', 'login', '--no-wait', '--json']
  }
  return undefined
}

function defaultCompleteArgs(tool: IdentityToolConfig): readonly string[] | undefined {
  if (tool.authCompleteArgs && tool.authCompleteArgs.length > 0) return tool.authCompleteArgs
  if (tool.mode === 'lark-cli') {
    return ['auth', 'login', '--device-code', '${DEVICE_CODE}', '--json']
  }
  return undefined
}

function defaultStatusArgs(tool: IdentityToolConfig): readonly string[] | undefined {
  if (tool.authStatusArgs && tool.authStatusArgs.length > 0) return tool.authStatusArgs
  if (tool.mode === 'lark-cli') {
    return ['whoami', '--as', 'user']
  }
  if (tool.mode === 'gh') {
    return ['auth', 'status']
  }
  return undefined
}

function parseAccountLabelFromStatus(stdout: string): string | undefined {
  const json = tryParseJsonPayload(stdout)
  if (json) {
    const nested =
      json.data && typeof json.data === 'object' && !Array.isArray(json.data)
        ? (json.data as Record<string, unknown>)
        : json
    return readStringField(nested, [
      'name',
      'user_name',
      'username',
      'user',
      'open_id',
      'identity',
      'account',
    ])
  }
  const ghMatch = /Logged in to [^\s]+ account ([^\s(]+)/i.exec(stdout)
  if (ghMatch?.[1]) return ghMatch[1]
  return undefined
}

function substituteAuthTokenPlaceholders(
  args: readonly string[],
  tokenValue: string,
  member: MemberIdentityRecord,
  paths: SandboxPaths,
): string[] {
  return args.map((arg) =>
    expandSandboxPlaceholders(arg, member, paths)
      .replaceAll('${TOKEN}', tokenValue)
      .replaceAll('${DEVICE_CODE}', tokenValue),
  )
}

export class IdentityAuthFlow {
  constructor(
    private readonly adapters: ToolAdapterEngine,
    private readonly runner: SandboxCommandRunner = defaultSandboxCommandRunner,
  ) {}

  async beginAuth(options: {
    readonly config: IdentitySandboxConfig
    readonly tool: IdentityToolConfig
    readonly member: MemberIdentityRecord
    readonly paths: SandboxPaths
    readonly resolveLarkApp?: () => LarkAppBootstrapCredentials | undefined
    readonly signal?: AbortSignal
  }): Promise<{ readonly result: ToolAuthBeginResult; readonly authMeta: MemberToolAuthMeta }> {
    const { config, tool, member, paths, signal } = options

    // For token-exchange tools backed by a source tool, guide the user to authorize the source tool.
    if (tool.mode === 'token-exchange' && tool.exchangeSourceTool) {
      const msg = `工具 "${tool.name}" 自动复用 "${tool.exchangeSourceTool}" 的凭证换票，请直接完成 "${tool.exchangeSourceTool}" 授权。`
      return {
        result: {
          ok: true,
          unionId: member.unionId,
          memberSlug: member.slug,
          toolName: tool.name,
          status: 'pending',
          message: msg,
        },
        authMeta: { lastMessage: msg },
      }
    }

    const beginArgs = defaultBeginArgs(tool)
    if (!beginArgs || beginArgs.length === 0) {
      throw new Error(
        `Tool "${tool.name}" has no non-blocking authBeginArgs configured; configure authBeginArgs or complete auth inside its sandbox`,
      )
    }

    const resolved = await this.adapters.resolveToolEnv({
      config,
      tool,
      member,
      paths,
      ...(signal ? { signal } : {}),
    })
    const env = this.adapters.buildHelperProcessEnv(resolved)

    if (tool.mode === 'lark-cli') {
      await this.ensureLarkCliInitialized({
        toolName: tool.name,
        paths,
        env,
        ...(options.resolveLarkApp ? { resolveLarkApp: options.resolveLarkApp } : {}),
        ...(signal ? { signal } : {}),
      })
    }

    const expandedArgs = beginArgs.map((arg) => expandSandboxPlaceholders(arg, member, paths))
    const execRes = await this.runner(tool.name, expandedArgs, {
      env,
      timeoutMs: AUTH_COMMAND_TIMEOUT_MS,
      ...(signal ? { signal } : {}),
    })

    const combinedRaw = `${execRes.stdout}\n${execRes.stderr}`.trim().slice(0, MAX_STORED_RAW_OUTPUT_CHARS)
    const parsed = parseAuthChallengeOutput(execRes.stdout, execRes.stderr)

    if (execRes.exitCode !== 0 && !parsed.verificationUrl && !parsed.deviceCode && !parsed.completeToken) {
      throw new Error(
        `Starting auth for "${tool.name}" failed (exit ${execRes.exitCode}): ${combinedRaw || 'no output'}`,
      )
    }

    const status = parsed.alreadyAuthorized ? 'authorized' : 'pending'
    const message = parsed.alreadyAuthorized
      ? `工具 "${tool.name}" 已处于有效授权状态。`
      : parsed.verificationUrl
        ? `请在浏览器打开专属链接完成 "${tool.name}" 授权${parsed.userCode ? `（验证码：${parsed.userCode}）` : ''}，完成后回复 /auth complete ${tool.name}。`
        : `已发起 "${tool.name}" 授权流程，请按提示完成验证后回复 /auth complete ${tool.name}。`

    const authMeta: MemberToolAuthMeta = {
      ...(parsed.accountLabel ? { accountLabel: parsed.accountLabel } : {}),
      ...(parsed.verificationUrl ? { verificationUrl: parsed.verificationUrl } : {}),
      ...(parsed.userCode ? { userCode: parsed.userCode } : {}),
      ...(parsed.deviceCode ? { deviceCode: parsed.deviceCode } : {}),
      ...(parsed.completeToken ? { completeToken: parsed.completeToken } : {}),
      ...(parsed.expiresAtMs !== undefined ? { expiresAtMs: parsed.expiresAtMs } : {}),
      lastMessage: message,
    }

    return {
      result: {
        ok: true,
        unionId: member.unionId,
        memberSlug: member.slug,
        toolName: tool.name,
        status,
        ...(parsed.verificationUrl ? { verificationUrl: parsed.verificationUrl } : {}),
        ...(parsed.userCode ? { userCode: parsed.userCode } : {}),
        ...(parsed.deviceCode ? { deviceCode: parsed.deviceCode } : {}),
        ...(parsed.completeToken ? { completeToken: parsed.completeToken } : {}),
        ...(parsed.expiresAtMs !== undefined ? { expiresAtMs: parsed.expiresAtMs } : {}),
        message,
        ...(combinedRaw ? { rawOutput: combinedRaw } : {}),
      },
      authMeta,
    }
  }

  async completeAuth(options: {
    readonly config: IdentitySandboxConfig
    readonly tool: IdentityToolConfig
    readonly member: MemberIdentityRecord
    readonly paths: SandboxPaths
    readonly existingGrant?: MemberToolGrantRecord
    readonly token?: string
    readonly signal?: AbortSignal
  }): Promise<{ readonly result: ToolAuthVerifyResult; readonly authMeta: MemberToolAuthMeta }> {
    const { config, tool, member, paths, existingGrant, signal } = options
    const completeArgs = defaultCompleteArgs(tool)
    if (!completeArgs || completeArgs.length === 0) {
      return this.verifyAuth({ config, tool, member, paths, ...(signal ? { signal } : {}) })
    }

    const tokenValue =
      options.token?.trim() ||
      existingGrant?.authMeta?.completeToken?.trim() ||
      existingGrant?.authMeta?.deviceCode?.trim() ||
      ''
    const needsToken = completeArgs.some(
      (a) => a.includes('${TOKEN}') || a.includes('${DEVICE_CODE}'),
    )
    if (needsToken && !tokenValue) {
      throw new Error(
        `No pending device_code or complete_token found for "${tool.name}"; run auth begin first or pass --token`,
      )
    }

    const resolved = await this.adapters.resolveToolEnv({
      config,
      tool,
      member,
      paths,
      ...(signal ? { signal } : {}),
    })
    const env = this.adapters.buildHelperProcessEnv(resolved)
    const args = substituteAuthTokenPlaceholders(completeArgs, tokenValue, member, paths)
    const execRes = await this.runner(tool.name, args, {
      env,
      timeoutMs: AUTH_COMMAND_TIMEOUT_MS,
      ...(signal ? { signal } : {}),
    })

    const combined = `${execRes.stdout}\n${execRes.stderr}`.trim()
    if (execRes.exitCode !== 0) {
      const msg = `完成 "${tool.name}" 授权失败（exit ${execRes.exitCode}）：${combined.slice(0, 240)}`
      return {
        result: {
          ok: false,
          authorized: false,
          unionId: member.unionId,
          memberSlug: member.slug,
          toolName: tool.name,
          status: 'pending',
          message: msg,
        },
        authMeta: {
          ...(existingGrant?.authMeta ?? {}),
          lastMessage: msg,
        },
      }
    }

    // Clear stale cached exchanged tokens for this member so downstream tools refresh immediately.
    this.adapters.invalidateMemberTokens(member.unionId)

    const accountLabel =
      parseAccountLabelFromStatus(execRes.stdout) ?? existingGrant?.authMeta?.accountLabel
    const message = `工具 "${tool.name}" 授权已完成${accountLabel ? `（${accountLabel}）` : ''}。`
    return {
      result: {
        ok: true,
        authorized: true,
        unionId: member.unionId,
        memberSlug: member.slug,
        toolName: tool.name,
        status: 'authorized',
        ...(accountLabel ? { accountLabel } : {}),
        message,
      },
      authMeta: {
        ...(accountLabel ? { accountLabel } : {}),
        lastMessage: message,
      },
    }
  }

  async verifyAuth(options: {
    readonly config: IdentitySandboxConfig
    readonly tool: IdentityToolConfig
    readonly member: MemberIdentityRecord
    readonly paths: SandboxPaths
    readonly signal?: AbortSignal
  }): Promise<{ readonly result: ToolAuthVerifyResult; readonly authMeta: MemberToolAuthMeta }> {
    const { config, tool, member, paths, signal } = options

    if (tool.mode === 'git') {
      const hasAuthor = Boolean(member.gitName?.trim() && member.gitEmail?.trim())
      const msg = hasAuthor
        ? `Git 身份已配置（${member.gitName}）。`
        : 'Git 尚未配置作者姓名和邮箱，可发送 /auth git <姓名> <邮箱> 完成配置。'
      return {
        result: {
          ok: true,
          authorized: hasAuthor,
          unionId: member.unionId,
          memberSlug: member.slug,
          toolName: tool.name,
          status: hasAuthor ? 'authorized' : 'pending',
          ...(member.gitName ? { accountLabel: member.gitName } : {}),
          message: msg,
        },
        authMeta: {
          ...(member.gitName ? { accountLabel: member.gitName } : {}),
          lastMessage: msg,
        },
      }
    }

    if (tool.mode === 'token-exchange') {
      try {
        this.adapters.invalidateMemberTokens(member.unionId, tool.name)
        await this.adapters.resolveToolEnv({
          config,
          tool,
          member,
          paths,
          ...(signal ? { signal } : {}),
        })
        const msg = `工具 "${tool.name}" 凭证换票验证通过。`
        return {
          result: {
            ok: true,
            authorized: true,
            unionId: member.unionId,
            memberSlug: member.slug,
            toolName: tool.name,
            status: 'authorized',
            message: msg,
          },
          authMeta: { lastMessage: msg },
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        return {
          result: {
            ok: false,
            authorized: false,
            unionId: member.unionId,
            memberSlug: member.slug,
            toolName: tool.name,
            status: 'expired',
            message: msg,
          },
          authMeta: { lastMessage: msg },
        }
      }
    }

    const statusArgs = defaultStatusArgs(tool)
    if (!statusArgs || statusArgs.length === 0) {
      const msg = `工具 "${tool.name}" 未配置 authStatusArgs，跳过在线校验。`
      return {
        result: {
          ok: true,
          authorized: false,
          unionId: member.unionId,
          memberSlug: member.slug,
          toolName: tool.name,
          status: 'pending',
          message: msg,
        },
        authMeta: { lastMessage: msg },
      }
    }

    const resolved = await this.adapters.resolveToolEnv({
      config,
      tool,
      member,
      paths,
      ...(signal ? { signal } : {}),
    })
    const env = this.adapters.buildHelperProcessEnv(resolved)
    const args = statusArgs.map((arg) => expandSandboxPlaceholders(arg, member, paths))
    const execRes = await this.runner(tool.name, args, {
      env,
      timeoutMs: AUTH_COMMAND_TIMEOUT_MS,
      ...(signal ? { signal } : {}),
    })
    if (execRes.exitCode === 0) {
      const accountLabel = parseAccountLabelFromStatus(execRes.stdout)
      const msg = `工具 "${tool.name}" 授权有效${accountLabel ? `（${accountLabel}）` : ''}。`
      return {
        result: {
          ok: true,
          authorized: true,
          unionId: member.unionId,
          memberSlug: member.slug,
          toolName: tool.name,
          status: 'authorized',
          ...(accountLabel ? { accountLabel } : {}),
          message: msg,
        },
        authMeta: {
          ...(accountLabel ? { accountLabel } : {}),
          lastMessage: msg,
        },
      }
    }

    const detail = `${execRes.stderr || execRes.stdout}`.trim().slice(0, 240)
    const msg = `工具 "${tool.name}" 未登录或凭证已失效${detail ? `：${detail}` : ''}。`
    return {
      result: {
        ok: false,
        authorized: false,
        unionId: member.unionId,
        memberSlug: member.slug,
        toolName: tool.name,
        status: 'expired',
        message: msg,
      },
      authMeta: { lastMessage: msg },
    }
  }

  /**
   * Auto-bootstrap the member sandbox's `.lark-cli/config.json` on first auth using the
   * triggering WorkMate bot's Feishu App ID/Secret piped strictly over stdin so an
   * empty per-member sandbox never fails with `lark-cli: not configured`.
   */
  private async ensureLarkCliInitialized(options: {
    readonly toolName: string
    readonly paths: SandboxPaths
    readonly env: NodeJS.ProcessEnv
    readonly resolveLarkApp?: () => LarkAppBootstrapCredentials | undefined
    readonly signal?: AbortSignal
  }): Promise<void> {
    const configPath = join(options.paths.homeDir, '.lark-cli', 'config.json')
    if (existsSync(configPath)) return

    const creds = options.resolveLarkApp?.()
    if (!creds?.appId?.trim() || !creds?.appSecret?.trim()) {
      throw new Error(
        `Sandbox "${options.toolName}" is not initialized and no enabled Feishu bot app credentials are available`,
      )
    }
    const brand = creds.brand === 'lark' ? 'lark' : 'feishu'
    const initRes = await this.runner(
      options.toolName,
      [
        'config',
        'init',
        '--app-id',
        creds.appId.trim(),
        '--app-secret-stdin',
        '--brand',
        brand,
        '--force-init',
      ],
      {
        env: options.env,
        stdin: `${creds.appSecret.trim()}\n`,
        timeoutMs: AUTH_COMMAND_TIMEOUT_MS,
        ...(options.signal ? { signal: options.signal } : {}),
      },
    )
    if (initRes.exitCode !== 0) {
      const detail = `${initRes.stderr || initRes.stdout}`.trim().slice(0, 240)
      throw new Error(
        `Failed to initialize "${options.toolName}" sandbox app config (exit ${initRes.exitCode})${
          detail ? `: ${detail}` : ''
        }`,
      )
    }
  }
}
