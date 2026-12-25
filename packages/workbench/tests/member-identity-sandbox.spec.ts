import { spawn } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseSlashCommand, type InboundLarkMessage, type LarkBotConfig } from '@workmate/channel-lark'
import { SessionIdentityError } from '../src/agent-tool-facade.js'
import {
  MemberIdentityService,
  buildIdentityShimContent,
  deriveMemberSlug,
  parseAuthChallengeOutput,
  parseExchangedTokenOutput,
  stripShimsDirFromPath,
  syncIdentityShellHooks,
  syncIdentityShims,
  validateToolName,
  type AuthAutoCompleterOptions,
  type SandboxCommandRunner,
} from '../src/identity/index.js'
import { handleIdentitySlashAuth } from '../src/identity/slash-auth.js'
import { attemptMidTurnSteer, STEER_QUEUED_REACTION_EMOJI } from '../src/inbound/turn-steer.js'
import {
  TurnStateRegistry,
  buildExecutingTurnContext,
  type ExecutingTurnContext,
} from '../src/inbound/turn-state-registry.js'
import { LARK_API_ROUTER } from '../src/routes/index.js'
import { SessionActor } from '../src/session-actor.js'
import { BridgeDatabase } from '../src/storage/database.js'
import { loopbackCliEnv } from './loopback-cli-env.js'

function spawnAsync(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<{ readonly status: number | null; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, [...args], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk)
    })
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk)
    })
    child.on('error', rejectPromise)
    child.on('close', (code) => {
      resolvePromise({ status: code, stdout, stderr })
    })
  })
}

const tempDirs: string[] = []

function makeTempDir(prefix = 'wm-identity-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeTestBot(overrides: Partial<LarkBotConfig> = {}): LarkBotConfig {
  return {
    id: 'bot-alpha',
    name: 'Alpha',
    enabled: true,
    larkAppId: 'cli_test_alpha',
    larkAppSecret: 'test-secret-value',
    workingDir: '/Users/demo/project',
    agentPreset: 'codex',
    dmPolicy: 'open',
    groupPolicy: 'open',
    allowedUsers: [],
    allowedUserProfiles: [],
    adminUsers: ['ou_admin_1'],
    adminUserProfiles: [],
    cotEnabled: false,
    cotToolResultEnabled: false,
    ...overrides,
  } as LarkBotConfig
}

function createHarness(options?: {
  readonly commandRunner?: SandboxCommandRunner
  readonly baseEnv?: NodeJS.ProcessEnv
  readonly executingTurns?: Map<string, ExecutingTurnContext>
  readonly externalToCanonical?: Map<string, string>
  readonly autoComplete?: AuthAutoCompleterOptions
  readonly linkedVerifyRetryDelayMs?: number
  readonly resolveLarkAppCredentials?: (botId?: string) => {
    readonly appId: string
    readonly appSecret: string
    readonly brand?: 'feishu' | 'lark'
  } | undefined
}) {
  const workmateHome = makeTempDir()
  const dataDir = join(workmateHome, 'workmate')
  const endpointFile = join(dataDir, 'cli-endpoint.json')
  const db = new BridgeDatabase(join(dataDir, 'workmate.db'))
  const executingTurns = options?.executingTurns ?? new Map<string, ExecutingTurnContext>()
  const externalToCanonical = options?.externalToCanonical ?? new Map<string, string>()

  const service = new MemberIdentityService({
    dataDir,
    endpointFile,
    db,
    ...(options?.commandRunner ? { commandRunner: options.commandRunner } : {}),
    ...(options?.baseEnv ? { baseEnv: options.baseEnv } : {}),
    ...(options?.autoComplete ? { autoComplete: options.autoComplete } : {}),
    ...(options?.linkedVerifyRetryDelayMs !== undefined
      ? { linkedVerifyRetryDelayMs: options.linkedVerifyRetryDelayMs }
      : {}),
    ...(options?.resolveLarkAppCredentials
      ? { resolveLarkAppCredentials: options.resolveLarkAppCredentials }
      : {}),
    resolveCliSessionIdentity: (rawSessionId, extSessionId) => {
      const trimmedRaw = rawSessionId?.trim() || undefined
      const trimmedExt = extSessionId?.trim() || undefined
      if (!trimmedRaw && !trimmedExt) {
        return { provided: false, unresolved: false }
      }
      const primary = trimmedRaw?.startsWith('ext:')
        ? externalToCanonical.get(trimmedRaw.slice(4))
        : trimmedRaw
      const extCanonical = trimmedExt ? externalToCanonical.get(trimmedExt) : undefined
      if (primary && extCanonical && primary !== extCanonical) {
        throw new SessionIdentityError(
          'session_identity_mismatch',
          'session identity conflict',
          409,
        )
      }
      const canonical = primary ?? extCanonical
      return {
        ...(canonical ? { canonicalSessionId: canonical } : {}),
        provided: true,
        unresolved: !canonical,
        rawSessionId: trimmedRaw ?? `ext:${trimmedExt}`,
        ...(trimmedExt ? { externalSessionId: trimmedExt } : {}),
      }
    },
    getExecutingTurnContext: (sid) => executingTurns.get(sid),
  })

  return { workmateHome, dataDir, endpointFile, db, service, executingTurns, externalToCanonical }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('member identity sandbox — schema, validation & adapters', () => {
  it('validates tool names and blocks reserved commands and path traversal', () => {
    expect(validateToolName('lark-cli')).toBe('lark-cli')
    expect(validateToolName('custom_cli.v2')).toBe('custom_cli.v2')
    expect(() => validateToolName('workmate')).toThrow(/reserved/i)
    expect(() => validateToolName('sh')).toThrow(/reserved/i)
    expect(() => validateToolName('node')).toThrow(/reserved/i)
    expect(() => validateToolName('../evil')).toThrow(/Invalid/)
    expect(() => validateToolName('bin/tool')).toThrow(/Invalid/)
  })

  it('derives deterministic collision-safe member slugs', () => {
    const first = deriveMemberSlug('on_alice', 'Alex Chen')
    expect(first).toBe('alex-chen')
    const second = deriveMemberSlug('on_alice_2', 'Alex Chen', new Set([first]))
    expect(second).not.toBe(first)
    expect(second.startsWith('alex-chen-')).toBe(true)
    const nonAscii = deriveMemberSlug('on_lin', '林晓')
    expect(nonAscii).toMatch(/^u-[a-f0-9]{8}$/)
  })

  it('enforces fail-closed resolution for disabled/unauthenticated/non-human/ambiguous turns', async () => {
    const { db, service, executingTurns } = createHarness()
    try {
      // Disabled by default -> passthrough
      const disabledRes = await service.resolveForExecution({
        toolName: 'lark-cli',
        sessionId: 'sess-1',
      })
      expect(disabledRes).toEqual({
        allowed: true,
        passthrough: true,
        toolName: 'lark-cli',
      })

      service.updateConfig({ enabled: true })

      // Host operator without session -> passthrough
      const hostRes = await service.resolveForExecution({
        toolName: 'lark-cli',
        isHostOperator: true,
      })
      expect(hostRes.allowed).toBe(true)
      expect(hostRes.passthrough).toBe(true)

      // Missing session from non-host caller -> denied fail-closed
      const noSessionRes = await service.resolveForExecution({
        toolName: 'lark-cli',
        isHostOperator: false,
      })
      expect(noSessionRes.allowed).toBe(false)
      expect(noSessionRes.code).toBe('missing_session_context')

      // Non-human turn (schedule/reminder with no active human turn) -> denied
      const nonHumanRes = await service.resolveForExecution({
        toolName: 'lark-cli',
        sessionId: 'sess-schedule',
      })
      expect(nonHumanRes.allowed).toBe(false)
      expect(nonHumanRes.code).toBe('non_human_turn_denied')

      // Mixed-sender batch -> denied as ambiguous
      executingTurns.set('sess-mixed', {
        botId: 'bot-alpha',
        larkAppId: 'cli_test_alpha',
        chatId: 'oc_team',
        chatType: 'group',
        senderOpenId: 'ou_alice',
        senderUnionId: 'on_alice',
        senderType: 'user',
        batchAllHuman: true,
        batchSenderOpenIds: ['ou_alice', 'ou_bob'],
        batchSenderUnionIds: ['on_alice', 'on_bob'],
        routeKey: 'r1',
        messageId: 'om_1',
        replyMode: 'reply',
        replyInThread: false,
      })
      const mixedRes = await service.resolveForExecution({
        toolName: 'git',
        sessionId: 'sess-mixed',
      })
      expect(mixedRes.allowed).toBe(false)
      expect(mixedRes.code).toBe('ambiguous_batch_sender')

      // Single human without lark-cli grant -> auth_required
      executingTurns.set('sess-alice', {
        botId: 'bot-alpha',
        larkAppId: 'cli_test_alpha',
        chatId: 'oc_team',
        chatType: 'group',
        senderOpenId: 'ou_alice',
        senderUnionId: 'on_alice',
        senderName: 'Alex Chen',
        senderType: 'user',
        batchAllHuman: true,
        batchSenderOpenIds: ['ou_alice'],
        batchSenderUnionIds: ['on_alice'],
        routeKey: 'r2',
        messageId: 'om_2',
        replyMode: 'reply',
        replyInThread: false,
      })
      const unauthRes = await service.resolveForExecution({
        toolName: 'lark-cli',
        sessionId: 'sess-alice',
      })
      expect(unauthRes.allowed).toBe(false)
      expect(unauthRes.code).toBe('auth_required')
      expect(unauthRes.authHint).toBe('/auth lark-cli')

      // Grant lark-cli -> allowed with isolated HOME & stripped host app env
      service.markGrantAuthorized({
        unionIdOrSlug: 'on_alice',
        toolName: 'lark-cli',
        accountLabel: 'Alex Chen',
      })
      const okRes = await service.resolveForExecution({
        toolName: 'lark-cli',
        sessionId: 'sess-alice',
      })
      expect(okRes.allowed).toBe(true)
      expect(okRes.member?.slug).toBe('alex-chen')
      expect(okRes.envSet?.HOME).toContain(join('identities', 'alex-chen', 'home'))
      expect(okRes.envUnset).toContain('FEISHU_APP_SECRET')

      // Audit log captured all outcomes
      const audits = service.listAuditEvents({ limit: 20 })
      expect(audits.some((e) => e.outcome === 'auth_required' && e.toolName === 'lark-cli')).toBe(
        true,
      )
      expect(audits.some((e) => e.outcome === 'allowed' && e.toolName === 'lark-cli')).toBe(true)
    } finally {
      service.dispose()
      db.close()
    }
  })

  it('propagates canonical union_id across bots and peer-ask delegations', async () => {
    const { db, service, executingTurns } = createHarness()
    try {
      service.updateConfig({ enabled: true })
      // Seed telemetry_sender_profiles mapping two different bot-scoped open_ids to the same union_id
      db.prepare(
        `INSERT INTO telemetry_sender_profiles (bot_id, open_id, union_id, name, sender_type, updated_at_ms)
         VALUES (?, ?, ?, ?, 'user', ?)`,
      ).run('bot-a', 'ou_botA_sam', 'on_sam_canonical', 'Sam', Date.now())
      db.prepare(
        `INSERT INTO telemetry_sender_profiles (bot_id, open_id, union_id, name, sender_type, updated_at_ms)
         VALUES (?, ?, ?, ?, 'user', ?)`,
      ).run('bot-b', 'ou_botB_sam', 'on_sam_canonical', 'Sam', Date.now())

      service.ensureMember({
        unionId: 'on_sam_canonical',
        displayName: 'Sam',
        gitName: 'Sam Dev',
        gitEmail: 'sam@example.com',
      })

      // Peer-ask turn on bot-b triggered by bot-a on behalf of Sam
      executingTurns.set('sess-peer', {
        botId: 'bot-b',
        larkAppId: 'cli_test_b',
        chatId: 'oc_team',
        chatType: 'group',
        trigger: 'peer-ask',
        senderOpenId: 'ou_botA',
        senderType: 'bot',
        batchAllHuman: false,
        originHumanOpenId: 'ou_botB_sam',
        originHumanUnionId: 'on_sam_canonical',
        originHumanName: 'Sam',
        routeKey: 'r-peer',
        messageId: 'ask_1',
        replyMode: 'new-topic',
        replyInThread: true,
      })

      const gitRes = await service.resolveForExecution({
        toolName: 'git',
        sessionId: 'sess-peer',
      })
      expect(gitRes.allowed).toBe(true)
      expect(gitRes.member?.unionId).toBe('on_sam_canonical')
      expect(gitRes.envSet?.GIT_AUTHOR_NAME).toBeUndefined()
      expect(gitRes.envSet?.GIT_AUTHOR_EMAIL).toBeUndefined()
      expect(gitRes.envUnset).toContain('GIT_AUTHOR_NAME')
      expect(gitRes.envUnset).toContain('GIT_AUTHOR_EMAIL')
      expect(gitRes.envUnset).toContain('GIT_COMMITTER_NAME')
      expect(gitRes.envUnset).toContain('GIT_COMMITTER_EMAIL')
      expect(gitRes.envSet?.GIT_CONFIG_NOSYSTEM).toBe('1')
      expect(gitRes.envSet?.GIT_SSH_COMMAND).toContain('IdentitiesOnly=yes')
      expect(gitRes.envSet?.GIT_SSH_COMMAND).toContain('IdentityAgent=none')
      expect(gitRes.envSet?.GIT_SSH_COMMAND).toContain(process.platform === 'win32' ? 'NUL' : '/dev/null')
      expect(gitRes.envUnset).toContain('SSH_AUTH_SOCK')
      expect(gitRes.envSet?.GIT_CONFIG_GLOBAL).toContain(join('identities', 'sam', 'git', 'gitconfig'))
      const gitConfigContent = readFileSync(gitRes.envSet!.GIT_CONFIG_GLOBAL!, 'utf8')
      expect(gitConfigContent).toContain('name = "Sam Dev"')
      expect(gitConfigContent).toContain('email = "sam@example.com"')
      expect(gitConfigContent).toContain('[credential]\n\thelper =')

      // If the member places a sandboxed SSH key, GIT_SSH_COMMAND switches to that key exclusively
      const memberSshKey = join(service.identitiesRoot, 'sam', 'ssh', 'id_ed25519')
      writeFileSync(memberSshKey, 'mock-member-key\n', { mode: 0o600 })
      const gitWithKeyRes = await service.resolveForExecution({
        toolName: 'git',
        sessionId: 'sess-peer',
      })
      expect(gitWithKeyRes.envSet?.GIT_SSH_COMMAND).toContain(memberSshKey)
      expect(gitWithKeyRes.envSet?.GIT_SSH_COMMAND).toContain('IdentitiesOnly=yes')
    } finally {
      service.dispose()
      db.close()
    }
  })

  it('supports profile-env + chained token-exchange with bounded TTL caching and invalidation', async () => {
    let exchangeCalls = 0
    const mockRunner: SandboxCommandRunner = async (command, args, opts) => {
      exchangeCalls += 1
      expect(command).toBe('corp-cli')
      expect(args).toEqual(['auth', 'get-repo-token'])
      expect(opts.env.CORP_CLI_PROFILE).toBe('lin-xiao')
      return {
        exitCode: 0,
        stdout: JSON.stringify({ data: { token: `ephemeral-token-${exchangeCalls}` } }),
        stderr: '',
      }
    }

    const { db, service, executingTurns } = createHarness({ commandRunner: mockRunner })
    try {
      service.updateConfig({ enabled: true })
      service.upsertTool({
        name: 'corp-cli',
        enabled: true,
        mode: 'profile-env',
        profileEnvKey: 'CORP_CLI_PROFILE',
        isolateHome: true,
        requireAuth: true,
        authBeginArgs: ['--json', 'auth', 'login', '--begin'],
        authCompleteArgs: ['--json', 'auth', 'login', '--complete', '${TOKEN}'],
        authStatusArgs: ['--json', 'auth', 'status'],
      })
      service.upsertTool({
        name: 'repo-cli',
        enabled: true,
        mode: 'token-exchange',
        targetEnvKey: 'REPO_CLI_USER_TOKEN',
        exchangeSourceTool: 'corp-cli',
        exchangeArgs: ['auth', 'get-repo-token'],
        exchangeJsonPath: 'data.token',
        exchangeCacheTtlSec: 300,
        isolateHome: true,
        requireAuth: true,
      })

      service.ensureMember({ unionId: 'on_lin', slug: 'lin-xiao', displayName: 'Lin Xiao' })
      service.markGrantAuthorized({ unionIdOrSlug: 'on_lin', toolName: 'corp-cli' })

      executingTurns.set('sess-lin', {
        botId: 'bot-alpha',
        larkAppId: 'cli_test_alpha',
        chatId: 'oc_team',
        chatType: 'group',
        senderOpenId: 'ou_lin',
        senderUnionId: 'on_lin',
        senderType: 'user',
        batchAllHuman: true,
        batchSenderOpenIds: ['ou_lin'],
        batchSenderUnionIds: ['on_lin'],
        routeKey: 'r-lin',
        messageId: 'om_lin',
        replyMode: 'reply',
        replyInThread: false,
      })

      // First resolve executes exchange helper; second hits cache
      const first = await service.resolveForExecution({
        toolName: 'repo-cli',
        sessionId: 'sess-lin',
      })
      const second = await service.resolveForExecution({
        toolName: 'repo-cli',
        sessionId: 'sess-lin',
      })
      expect(first.allowed).toBe(true)
      expect(first.envSet?.REPO_CLI_USER_TOKEN).toBe('ephemeral-token-1')
      expect(second.envSet?.REPO_CLI_USER_TOKEN).toBe('ephemeral-token-1')
      expect(exchangeCalls).toBe(1)

      // Reset clears cache and revokes grant
      service.resetMember('on_lin', 'repo-cli')
      const third = await service.resolveForExecution({
        toolName: 'repo-cli',
        sessionId: 'sess-lin',
      })
      // Still authorized via exchangeSourceTool (`corp-cli`), refreshes token!
      expect(third.allowed).toBe(true)
      expect(third.envSet?.REPO_CLI_USER_TOKEN).toBe('ephemeral-token-2')
      expect(exchangeCalls).toBe(2)

      // Non-human service override works when explicitly enabled
      service.upsertTool({
        name: 'corp-cli',
        enabled: true,
        mode: 'profile-env',
        profileEnvKey: 'CORP_CLI_PROFILE',
        serviceIdentityOverride: { CORP_AUTH_AS: 'app' },
      })
      service.updateConfig({ allowNonHumanServiceIdentity: true })
      const serviceRes = await service.resolveForExecution({
        toolName: 'corp-cli',
        sessionId: 'sess-cron',
      })
      expect(serviceRes.allowed).toBe(true)
      expect(serviceRes.envSet?.CORP_AUTH_AS).toBe('app')
    } finally {
      service.dispose()
      db.close()
    }
  })

  it('parses auth challenges and runs remote begin/complete/verify + /auth DM-only delivery', async () => {
    expect(
      parseAuthChallengeOutput(
        JSON.stringify({
          verification_uri_complete: 'https://auth.example.com/device?code=ABCD-1234',
          user_code: 'ABCD-1234',
          device_code: 'dev-code-xyz',
          expires_in: 300,
        }),
      ),
    ).toMatchObject({
      verificationUrl: 'https://auth.example.com/device?code=ABCD-1234',
      userCode: 'ABCD-1234',
      deviceCode: 'dev-code-xyz',
    })
    expect(parseExchangedTokenOutput('  raw-token-value\n')).toBe('raw-token-value')
    expect(parseSlashCommand('/auth lark-cli')).toEqual({ name: 'auth', args: 'lark-cli' })

    const calls: Array<{ cmd: string; args: readonly string[]; stdin?: string }> = []
    const mockRunner: SandboxCommandRunner = async (cmd, args, opts) => {
      calls.push({ cmd, args, ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}) })
      if (args[0] === 'config' && args[1] === 'init') {
        // Simulate lark-cli writing config.json inside the isolated HOME
        const cfgDir = join(opts.env.HOME ?? '', '.lark-cli')
        const { mkdirSync } = await import('node:fs')
        mkdirSync(cfgDir, { recursive: true })
        writeFileSync(join(cfgDir, 'config.json'), JSON.stringify({ appId: 'cli_test_alpha' }))
        return { exitCode: 0, stdout: 'OK: Configuration saved', stderr: '' }
      }
      if (args.includes('--no-wait')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            verification_uri_complete: 'https://auth.example.com/verify?c=9999',
            user_code: '9999',
            device_code: 'dev-9999',
          }),
          stderr: '',
        }
      }
      if (args.includes('--device-code')) {
        expect(args).toContain('dev-9999')
        return {
          exitCode: 0,
          stdout: JSON.stringify({ name: 'Alex Chen' }),
          stderr: '',
        }
      }
      if (args[0] === 'whoami') {
        return { exitCode: 0, stdout: JSON.stringify({ name: 'Alex Chen' }), stderr: '' }
      }
      return { exitCode: 1, stdout: '', stderr: 'unexpected' }
    }

    const { db, service } = createHarness({
      commandRunner: mockRunner,
      resolveLarkAppCredentials: (botId) =>
        botId === 'bot-alpha'
          ? { appId: 'cli_test_alpha', appSecret: 'test-secret-value', brand: 'feishu' }
          : undefined,
    })
    try {
      service.updateConfig({ enabled: true })
      const bot = makeTestBot()
      const groupReplies: string[] = []
      const dms: Array<{ openId: string; text: string }> = []

      // Trigger `/auth lark-cli` from a group chat -> link MUST go to DM, NEVER group reply
      await handleIdentitySlashAuth(service, {
        bot,
        isGroupChat: true,
        senderOpenId: 'ou_alex',
        senderUnionId: 'on_alex',
        senderName: 'Alex Chen',
        senderType: 'user',
        args: 'lark-cli',
        reply: async (t) => {
          groupReplies.push(t)
        },
        sendDirectMessage: async (openId, text) => {
          dms.push({ openId, text })
        },
      })

      expect(dms).toHaveLength(1)
      expect(dms[0]!.openId).toBe('ou_alex')
      expect(dms[0]!.text).toContain('https://auth.example.com/verify?c=9999')
      expect(groupReplies[0]).not.toContain('https://auth.example.com')
      expect(groupReplies[0]).toContain('私聊')

      // Verify lark-cli config init ran automatically once with appSecret strictly via stdin
      const initCalls = calls.filter((c) => c.args[0] === 'config' && c.args[1] === 'init')
      expect(initCalls).toHaveLength(1)
      expect(initCalls[0]!.args).toContain('--app-secret-stdin')
      expect(initCalls[0]!.args).toContain('--force-init')
      expect(initCalls[0]!.args.join(' ')).not.toContain('test-secret-value')
      expect(initCalls[0]!.stdin).toBe('test-secret-value\n')

      // Second beginAuth skips config init because config.json already exists in sandbox
      await service.beginAuth({
        unionIdOrSlug: 'on_alex',
        toolName: 'lark-cli',
        botId: 'bot-alpha',
      })
      expect(calls.filter((c) => c.args[0] === 'config' && c.args[1] === 'init')).toHaveLength(1)

      // Complete & verify in DM
      const dmReplies: string[] = []
      await handleIdentitySlashAuth(service, {
        bot,
        isGroupChat: false,
        senderOpenId: 'ou_alex',
        senderUnionId: 'on_alex',
        senderType: 'user',
        args: 'complete lark-cli',
        reply: async (t) => {
          dmReplies.push(t)
        },
      })
      expect(dmReplies[0]).toContain('已完成')

      await handleIdentitySlashAuth(service, {
        bot,
        isGroupChat: false,
        senderOpenId: 'ou_alex',
        senderUnionId: 'on_alex',
        senderType: 'user',
        args: 'status',
        reply: async (t) => {
          dmReplies.push(t)
        },
      })
      expect(dmReplies[1]).toContain('lark-cli')
      expect(dmReplies[1]).toContain('已授权')
      expect(calls.length).toBeGreaterThanOrEqual(2)
    } finally {
      service.dispose()
      db.close()
    }
  })

  it('supports one-command /auth all -> DM bundle -> /auth complete with linked token-exchange auto-verify', async () => {
    const mockRunner: SandboxCommandRunner = async (cmd, args, opts) => {
      if (cmd === 'lark-cli' && args[0] === 'config' && args[1] === 'init') {
        const cfgDir = join(opts.env.HOME ?? '', '.lark-cli')
        const { mkdirSync } = await import('node:fs')
        mkdirSync(cfgDir, { recursive: true })
        writeFileSync(join(cfgDir, 'config.json'), JSON.stringify({ appId: 'cli_test_alpha' }))
        return { exitCode: 0, stdout: 'OK', stderr: '' }
      }
      if (cmd === 'lark-cli' && args.includes('--no-wait')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            verification_uri_complete: 'https://lark.example.com/auth?c=LARK1',
            user_code: 'LARK1',
            device_code: 'dev-lark-1',
          }),
          stderr: '',
        }
      }
      if (cmd === 'lark-cli' && args.includes('--device-code')) {
        return { exitCode: 0, stdout: JSON.stringify({ name: 'Alex Chen' }), stderr: '' }
      }
      if (cmd === 'corp-cli' && args.includes('--begin')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            verification_url: 'https://corp.example.com/device?c=CORP1',
            user_code: 'CORP1',
            complete_token: 'tok-corp-1',
          }),
          stderr: '',
        }
      }
      if (cmd === 'corp-cli' && args.includes('--complete')) {
        expect(args).toContain('tok-corp-1')
        return { exitCode: 0, stdout: JSON.stringify({ user: 'alex.chen' }), stderr: '' }
      }
      if (cmd === 'corp-cli' && args.includes('get-repo-token')) {
        return { exitCode: 0, stdout: JSON.stringify({ token: 'repo-jwt-ok' }), stderr: '' }
      }
      if (cmd === 'broken-cli' && args.includes('--begin')) {
        return { exitCode: 1, stdout: '', stderr: 'upstream timeout' }
      }
      return { exitCode: 0, stdout: '{}', stderr: '' }
    }

    const { db, service } = createHarness({
      commandRunner: mockRunner,
      resolveLarkAppCredentials: () => ({
        appId: 'cli_test_alpha',
        appSecret: 'test-secret-value',
        brand: 'feishu',
      }),
    })
    try {
      service.updateConfig({ enabled: true })
      service.upsertTool({
        name: 'corp-cli',
        enabled: true,
        mode: 'profile-env',
        profileEnvKey: 'CORP_PROFILE',
        isolateHome: false,
        authBeginArgs: ['--json', 'auth', 'login', '--begin'],
        authCompleteArgs: ['--json', 'auth', 'login', '--complete', '${TOKEN}'],
        authStatusArgs: ['--json', 'auth', 'status'],
      })
      service.upsertTool({
        name: 'repo-cli',
        enabled: true,
        mode: 'token-exchange',
        targetEnvKey: 'REPO_JWT',
        exchangeSourceTool: 'corp-cli',
        exchangeArgs: ['auth', 'get-repo-token'],
        isolateHome: true,
      })
      service.upsertTool({
        name: 'broken-cli',
        enabled: true,
        mode: 'isolated-home',
        authBeginArgs: ['auth', 'login', '--begin'],
      })

      const bot = makeTestBot()
      const groupReplies: string[] = []
      const dms: Array<{ openId: string; text: string }> = []

      // Single `/auth all` in group chat triggers all remote-begin tools in parallel,
      // isolates failure of broken-cli, and sends all links in ONE DM without leaking to group.
      await handleIdentitySlashAuth(service, {
        bot,
        isGroupChat: true,
        senderOpenId: 'ou_alex',
        senderUnionId: 'on_alex',
        senderName: 'Alex Chen',
        senderType: 'user',
        args: 'all',
        reply: async (t) => {
          groupReplies.push(t)
        },
        sendDirectMessage: async (openId, text) => {
          dms.push({ openId, text })
        },
      })

      expect(dms).toHaveLength(1)
      expect(dms[0]!.text).toContain('https://lark.example.com/auth?c=LARK1')
      expect(dms[0]!.text).toContain('https://corp.example.com/device?c=CORP1')
      expect(dms[0]!.text).toContain('repo-cli')
      expect(dms[0]!.text).toContain('broken-cli')
      expect(dms[0]!.text).toContain('/auth complete')
      expect(groupReplies[0]).not.toContain('https://lark.example.com')
      expect(groupReplies[0]).not.toContain('https://corp.example.com')
      expect(groupReplies[0]).toContain('2 项待授权工具')

      // Single `/auth complete` finishes both pending tools AND auto-verifies linked `repo-cli`!
      const completeReplies: string[] = []
      await handleIdentitySlashAuth(service, {
        bot,
        isGroupChat: false,
        senderOpenId: 'ou_alex',
        senderUnionId: 'on_alex',
        senderType: 'user',
        args: 'complete',
        reply: async (t) => {
          completeReplies.push(t)
        },
      })

      expect(completeReplies[0]).toContain('成功 3')
      expect(completeReplies[0]).toContain('lark-cli')
      expect(completeReplies[0]).toContain('corp-cli')
      expect(completeReplies[0]).toContain('repo-cli')

      // Grants persisted as authorized for all 3 tools
      const memberView = service.getMemberView('on_alex')
      const statusOf = (name: string) => memberView?.grants.find((g) => g.toolName === name)?.status
      expect(statusOf('lark-cli')).toBe('authorized')
      expect(statusOf('corp-cli')).toBe('authorized')
      expect(statusOf('repo-cli')).toBe('authorized')
    } finally {
      service.dispose()
      db.close()
    }
  })

  it('accepts lark-cli partial-scope exit 3 authorization_complete and rejects exit-0 unauthenticated status payloads', async () => {
    let larkLoggedIn = false
    const runner: SandboxCommandRunner = async (command, args) => {
      if (command === 'lark-cli' && args[0] === 'config' && args[1] === 'init') {
        return { exitCode: 0, stdout: 'ok', stderr: '' }
      }
      if (command === 'lark-cli' && args[0] === 'auth' && args.includes('--no-wait')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            verification_uri_complete: 'https://open.example.test/oauth/device?code=PARTIAL-1',
            user_code: 'PARTIAL-1',
            device_code: 'dev-partial-1',
            expires_in: 600,
          }),
          stderr: '',
        }
      }
      if (command === 'lark-cli' && args[0] === 'auth' && args.includes('--device-code')) {
        larkLoggedIn = true
        return {
          exitCode: 3,
          stdout: JSON.stringify({
            already_granted: [],
            event: 'authorization_complete',
            granted: ['docs:document.content:read', 'wiki:node:read'],
            missing: ['mail:user_mailbox.rule:write', 'mail:user_mailbox.folder:read'],
          }),
          stderr: '',
        }
      }
      if (command === 'lark-cli' && args[0] === 'whoami') {
        return {
          exitCode: 0,
          stdout: JSON.stringify(
            larkLoggedIn
              ? {
                  identity: 'user',
                  available: true,
                  tokenStatus: 'ready',
                  onBehalfOf: { userName: 'Alex Chen', openId: 'ou_alex' },
                }
              : {
                  identity: 'user',
                  available: false,
                  tokenStatus: 'missing',
                  hint: 'run: lark-cli auth login --help',
                },
          ),
          stderr: '',
        }
      }
      return { exitCode: 1, stdout: '', stderr: 'unexpected' }
    }

    const { db, service } = createHarness({
      commandRunner: runner,
      resolveLarkAppCredentials: () => ({
        appId: 'cli_test_partial',
        appSecret: 'sec_test_partial',
        brand: 'feishu',
      }),
    })

    try {
      service.updateConfig({ enabled: true })
      service.ensureMember({ unionId: 'on_alex', displayName: 'Alex Chen' })

      // Before login, lark-cli whoami exits 0 with available:false -> must NOT be treated as authorized
      const beforeVerify = await service.verifyAuth({
        unionIdOrSlug: 'on_alex',
        toolName: 'lark-cli',
      })
      expect(beforeVerify.authorized).toBe(false)
      expect(beforeVerify.status).toBe('expired')

      // Begin + partial-scope complete (exit 3, event=authorization_complete, granted non-empty)
      await service.beginAuth({
        unionIdOrSlug: 'on_alex',
        toolName: 'lark-cli',
        botId: 'bot-1',
      })
      const completed = await service.completeAuth({
        unionIdOrSlug: 'on_alex',
        toolName: 'lark-cli',
      })
      expect(completed.ok).toBe(true)
      expect(completed.authorized).toBe(true)
      expect(completed.status).toBe('authorized')
      expect(completed.message).toContain('跳过 2 项未开通的可选权限')

      // After login, verify extracts real userName from onBehalfOf (not generic "user")
      const afterVerify = await service.verifyAuth({
        unionIdOrSlug: 'on_alex',
        toolName: 'lark-cli',
      })
      expect(afterVerify.authorized).toBe(true)
      expect(afterVerify.accountLabel).toBe('Alex Chen')
    } finally {
      service.dispose()
      db.close()
    }
  })

  it('surfaces Feishu 230013 app availability guidance instead of raw axios 400 when DM delivery fails', async () => {
    const runner: SandboxCommandRunner = async (command, args) => {
      if (command === 'lark-cli' && args[0] === 'config' && args[1] === 'init') {
        return { exitCode: 0, stdout: 'ok', stderr: '' }
      }
      if (command === 'lark-cli' && args[0] === 'auth' && args.includes('--no-wait')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            verification_uri_complete: 'https://open.example.test/oauth/device?code=AVAIL-1',
            user_code: 'AVAIL-1',
            device_code: 'dev-avail-1',
          }),
          stderr: '',
        }
      }
      return { exitCode: 1, stdout: '', stderr: 'unexpected' }
    }

    const { db, service } = createHarness({
      commandRunner: runner,
      resolveLarkAppCredentials: () => ({
        appId: 'cli_test_avail',
        appSecret: 'sec_test_avail',
        brand: 'feishu',
      }),
    })

    try {
      service.updateConfig({ enabled: true })
      const bot = makeTestBot()
      const groupReplies: string[] = []
      const axiosLike400 = Object.assign(new Error('Request failed with status code 400'), {
        response: {
          status: 400,
          data: { code: 230013, msg: 'Bot has NO availability to this user.' },
        },
      })

      await handleIdentitySlashAuth(service, {
        bot,
        isGroupChat: true,
        senderOpenId: 'ou_outsider',
        senderUnionId: 'on_outsider',
        senderName: 'Sam',
        senderType: 'user',
        args: 'all',
        reply: async (t) => {
          groupReplies.push(t)
        },
        sendDirectMessage: async () => {
          throw axiosLike400
        },
      })

      expect(groupReplies).toHaveLength(1)
      expect(groupReplies[0]).toContain('230013')
      expect(groupReplies[0]).toContain('可用范围')
      expect(groupReplies[0]).not.toContain('Request failed with status code 400')
      expect(groupReplies[0]).not.toContain('AVAIL-1')
    } finally {
      service.dispose()
      db.close()
    }
  })
})

describe('cross-sender batch splitting & steer union_id tainting', () => {
  it('splits queued batches by coalesceGroupKey while still coalescing same-sender follow-ups', async () => {
    const actor = new SessionActor('sess-group')
    actor.state = 'running'
    const ac = new AbortController()

    // Occupy the active slot first
    const holdRelease = await actor.acquireTurnSlot(ac.signal, () => false)
    expect(holdRelease).toBeDefined()

    const alice1Promise = actor.acquireCoalescedTurnSlot('alice-1', {
      coalesce: true,
      coalesceGroupKey: 'on_alice',
      signal: ac.signal,
      isAborted: () => false,
    })
    const alice2Promise = actor.acquireCoalescedTurnSlot('alice-2', {
      coalesce: true,
      coalesceGroupKey: 'on_alice',
      signal: ac.signal,
      isAborted: () => false,
    })
    // Bob arrives with a different key -> must NOT join Alice's batch!
    const bob1Promise = actor.acquireCoalescedTurnSlot('bob-1', {
      coalesce: true,
      coalesceGroupKey: 'on_bob',
      signal: ac.signal,
      isAborted: () => false,
    })
    const bob2Promise = actor.acquireCoalescedTurnSlot('bob-2', {
      coalesce: true,
      coalesceGroupKey: 'on_bob',
      signal: ac.signal,
      isAborted: () => false,
    })

    // Release active turn -> Alice's batch acquires slot first
    holdRelease!()
    const aliceSlot = await alice1Promise
    expect(aliceSlot.role).toBe('leader')
    if (aliceSlot.role === 'leader') {
      expect(aliceSlot.items).toEqual(['alice-1', 'alice-2'])
      aliceSlot.finishBatch()
      aliceSlot.release()
    }
    expect((await alice2Promise).role).toBe('follower')

    // Bob's batch acquires slot second with both of Bob's messages coalesced
    const bobSlot = await bob1Promise
    expect(bobSlot.role).toBe('leader')
    if (bobSlot.role === 'leader') {
      expect(bobSlot.items).toEqual(['bob-1', 'bob-2'])
      bobSlot.finishBatch()
      bobSlot.release()
    }
    expect((await bob2Promise).role).toBe('follower')
  })

  it('tracks batchSenderUnionIds in ExecutingTurnContext and taints/rolls back on steer', () => {
    const bot = makeTestBot()
    const ctx = buildExecutingTurnContext(
      bot,
      {
        messageId: 'om_1',
        chatId: 'oc_team',
        chatType: 'group',
        senderOpenId: 'ou_alice',
        senderUnionId: 'on_alice',
        senderType: 'user',
        text: 'hello',
        mentions: [],
        imageKeys: [],
        fileKeys: [],
        receivedAtMs: Date.now(),
      } as never,
      {
        action: 'agent',
        trigger: 'mention',
        routeKey: 'r1',
        workingDir: '/Users/demo/project',
        workspaceName: 'demo',
        agentPreset: 'codex',
        replyMode: 'reply',
        sessionMode: 'thread',
        allowSilentEmptyReply: false,
        autoCloseAfterCompletion: false,
      } as never,
    )
    expect(ctx.senderUnionId).toBe('on_alice')
    expect(ctx.batchSenderUnionIds).toEqual(['on_alice'])

    const registry = new TurnStateRegistry()
    registry.executingTurnBySession.set('sess-1', ctx)
    const rollback = registry.taintExecutingTurnForSteer('sess-1', {
      senderType: 'user',
      senderOpenId: 'ou_bob',
      senderUnionId: 'on_bob',
    })
    expect(registry.executingTurnBySession.get('sess-1')?.batchSenderUnionIds).toEqual([
      'on_alice',
      'on_bob',
    ])
    rollback()
    expect(registry.executingTurnBySession.get('sess-1')?.batchSenderUnionIds).toEqual(['on_alice'])
  })
})

describe('real subprocess identity shim E2E & route policy registration', () => {
  it('registers all identity routes with explicit fail-closed auth policies', () => {
    const matchedResolve = LARK_API_ROUTER.match('POST', ['agent', 'identity', 'resolve'])
    expect(matchedResolve?.definition.policy).toBe('owner_or_cli')
    const matchedConfig = LARK_API_ROUTER.match('PUT', ['identity', 'config'])
    expect(matchedConfig?.definition.policy).toBe('console_admin')
    const matchedDeleteTool = LARK_API_ROUTER.match('DELETE', ['identity', 'tools', 'demo-cli'])
    expect(matchedDeleteTool?.definition.policy).toBe('console_admin_destructive')
    const matchedReset = LARK_API_ROUTER.match('POST', ['identity', 'members', 'on_alice', 'reset'])
    expect(matchedReset?.definition.policy).toBe('console_admin_destructive')
  })

  it('executes real shim binary -> HTTP resolve -> isolated env & fail-closed rejection', async () => {
    const rootDir = makeTempDir('wm-shim-e2e-')
    const dataDir = join(rootDir, 'workmate')
    const fakeHostBinDir = join(rootDir, 'host-bin')
    const cliEntry = resolve(
      fileURLToPath(import.meta.url),
      '../../../../dist/workmate.mjs',
    )
    expect(existsSync(cliEntry)).toBe(true)

    // Create a fake host CLI binary that prints its effective HOME & MY_PROFILE
    const fakeToolPath = join(fakeHostBinDir, 'demo-tool')
    const { mkdirSync } = await import('node:fs')
    mkdirSync(fakeHostBinDir, { recursive: true })
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(
      fakeToolPath,
      [
        '#!/bin/sh',
        'echo "REAL_HOME=$HOME|PROFILE=${DEMO_PROFILE:-unset}|HOST_SECRET=${HOST_SECRET:-unset}|ARGS=$*"',
        '',
      ].join('\n'),
      { mode: 0o755 },
    )
    chmodSync(fakeToolPath, 0o755)

    // Start local workbench mock HTTP server backed by real MemberIdentityService
    const db = new BridgeDatabase(join(dataDir, 'workmate.db'))
    const executingTurns = new Map<string, ExecutingTurnContext>()
    const endpointFile = join(dataDir, 'cli-endpoint.json')
    const token = 'test-cli-bearer-token-0123456789abcdef'

    const service = new MemberIdentityService({
      dataDir,
      endpointFile,
      db,
      cliEntry,
      resolveCliSessionIdentity: (raw) =>
        raw ? { canonicalSessionId: raw, provided: true, unresolved: false, rawSessionId: raw } : { provided: false, unresolved: false },
      getExecutingTurnContext: (sid) => executingTurns.get(sid),
    })

    service.updateConfig({ enabled: true })
    service.upsertTool({
      name: 'demo-tool',
      enabled: true,
      mode: 'profile-env',
      profileEnvKey: 'DEMO_PROFILE',
      isolateHome: true,
      requireAuth: true,
      stripEnvKeys: ['HOST_SECRET'],
    })
    service.ensureMember({ unionId: 'on_alice', slug: 'alice', displayName: 'Alice' })
    service.markGrantAuthorized({ unionIdOrSlug: 'on_alice', toolName: 'demo-tool' })

    const server = createServer((req, res) => {
      if (req.headers.authorization !== `Bearer ${token}`) {
        res.statusCode = 401
        res.end(JSON.stringify({ ok: false, allowed: false }))
        return
      }
      const chunks: Buffer[] = []
      req.on('data', (c) => chunks.push(c as Buffer))
      req.on('end', () => {
        void (async () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as {
            toolName?: string
            sessionId?: string
          }
          const result = await service.resolveForExecution({
            toolName: body.toolName ?? '',
            sessionId: (req.headers['x-workmate-session-id'] as string) || body.sessionId,
            externalSessionId: req.headers['x-workmate-external-session-id'] as string | undefined,
          })
          res.setHeader('content-type', 'application/json')
          res.statusCode = result.allowed ? 200 : 403
          res.end(JSON.stringify({ ok: result.allowed, ...result }))
        })()
      })
    })

    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
    try {
      const port = (server.address() as AddressInfo).port
      writeFileSync(
        endpointFile,
        JSON.stringify({
          apiBaseUrl: `http://127.0.0.1:${port}/api/workmate`,
          publicBaseUrl: `http://127.0.0.1:${port}`,
          token,
        }),
        'utf8',
      )

      const shimsReport = service.syncShims()
      expect(shimsReport.installed).toContain('demo-tool')

      // Check shim content generation helper directly
      const shimFile = buildIdentityShimContent({
        toolName: 'demo-tool',
        endpointFile,
        cliEntry,
        shimsDir: shimsReport.shimsDir,
        platform: 'darwin',
      })
      expect(shimFile.content).toContain("_identity-shim 'demo-tool'")

      // 1) Authorized member Alice runs `demo-tool hello` via PATH shim
      executingTurns.set('sess-alice', {
        botId: 'bot-1',
        larkAppId: 'cli_test',
        chatId: 'oc_team',
        chatType: 'group',
        senderOpenId: 'ou_alice',
        senderUnionId: 'on_alice',
        senderType: 'user',
        batchAllHuman: true,
        batchSenderOpenIds: ['ou_alice'],
        batchSenderUnionIds: ['on_alice'],
        routeKey: 'r1',
        messageId: 'om_1',
        replyMode: 'reply',
        replyInThread: false,
      })

      const shimEnv = loopbackCliEnv({
        WORKMATE_DATA_DIR: dataDir,
        PATH: [shimsReport.shimsDir, fakeHostBinDir].join(delimiter),
      })
      const okRun = await spawnAsync('demo-tool', ['hello', 'world'], {
        ...shimEnv,
        DSH_SESSION_ID: 'sess-alice',
        HOST_SECRET: 'host-owner-secret-must-be-stripped',
      })
      expect(okRun.status).toBe(0)
      expect(okRun.stdout).toContain(`REAL_HOME=${join(rootDir, 'identities', 'alice', 'home')}`)
      expect(okRun.stdout).toContain('PROFILE=alice')
      expect(okRun.stdout).toContain('HOST_SECRET=unset')
      expect(okRun.stdout).toContain('ARGS=hello world')

      // 2) Unauthorized member Bob is blocked fail-closed (exit 77, real binary never runs)
      executingTurns.set('sess-bob', {
        botId: 'bot-1',
        larkAppId: 'cli_test',
        chatId: 'oc_team',
        chatType: 'group',
        senderOpenId: 'ou_bob',
        senderUnionId: 'on_bob',
        senderName: 'Bob',
        senderType: 'user',
        batchAllHuman: true,
        batchSenderOpenIds: ['ou_bob'],
        batchSenderUnionIds: ['on_bob'],
        routeKey: 'r2',
        messageId: 'om_2',
        replyMode: 'reply',
        replyInThread: false,
      })

      const blockedRun = await spawnAsync('demo-tool', ['secret-op'], {
        ...shimEnv,
        DSH_SESSION_ID: 'sess-bob',
      })
      expect(blockedRun.status).toBe(77)
      expect(blockedRun.stdout).toBe('')
      expect(blockedRun.stderr).toContain('auth_required')
      expect(blockedRun.stderr).toContain('/auth demo-tool')

      // 3) Disabling sandbox removes managed shims while preserving unrelated files
      const customFile = join(shimsReport.shimsDir, 'unrelated-keep')
      writeFileSync(customFile, '#!/bin/sh\necho keep\n', { mode: 0o755 })
      const disabledReport = service.updateConfig({ enabled: false }).shims
      expect(disabledReport.removed).toContain('demo-tool')
      expect(existsSync(join(shimsReport.shimsDir, 'demo-tool'))).toBe(false)
      expect(existsSync(customFile)).toBe(true)
    } finally {
      server.close()
      service.dispose()
      db.close()
    }
  })

  it('keeps identity-shims at front of PATH across zsh -c, zsh -lc, and bash -c despite user dotfile PATH overrides', async () => {
    if (process.platform === 'win32') return
    const rootDir = makeTempDir('wm-shell-hook-e2e-')
    const dataDir = join(rootDir, 'workmate')
    const binDir = join(dataDir, 'bin')
    const shimsDir = join(dataDir, 'identity-shims')
    const fakeHostBinDir = join(rootDir, 'host-bin')
    const fakeUserHome = join(rootDir, 'user-home')
    const { mkdirSync } = await import('node:fs')
    mkdirSync(binDir, { recursive: true })
    mkdirSync(shimsDir, { recursive: true })
    mkdirSync(fakeHostBinDir, { recursive: true })
    mkdirSync(fakeUserHome, { recursive: true })

    // Create both host binary and shim marker binary
    writeFileSync(join(fakeHostBinDir, 'demo-tool'), '#!/bin/sh\necho "FROM_HOST"\n', { mode: 0o755 })
    writeFileSync(join(shimsDir, 'demo-tool'), '#!/bin/sh\necho "FROM_SHIM"\n', { mode: 0o755 })

    // User dotfiles aggressively prepend fakeHostBinDir ahead of PATH (simulating ~/.zshenv, ~/.zprofile, ~/.zshrc)
    writeFileSync(
      join(fakeUserHome, '.zshenv'),
      `export USER_ZSHENV_LOADED=1\nexport PATH="${fakeHostBinDir}:$PATH"\n`,
    )
    writeFileSync(
      join(fakeUserHome, '.zprofile'),
      `export USER_ZPROFILE_LOADED=1\nexport PATH="${fakeHostBinDir}:$PATH"\n`,
    )
    writeFileSync(
      join(fakeUserHome, '.zshrc'),
      `export USER_ZSHRC_LOADED=1\nexport PATH="${fakeHostBinDir}:$PATH"\n`,
    )
    const origBashEnv = join(fakeUserHome, 'orig-bash-env.sh')
    writeFileSync(origBashEnv, `export USER_BASHENV_LOADED=1\nexport PATH="${fakeHostBinDir}:$PATH"\n`)

    const { zshHookDir, bashHookFile } = syncIdentityShellHooks(dataDir, process.platform)
    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: fakeUserHome,
      WORKMATE_HOST_HOME: fakeUserHome,
      WORKMATE_IDENTITY_SHIMS_DIR: shimsDir,
      WORKMATE_BIN_DIR: binDir,
      PATH: [shimsDir, binDir, fakeHostBinDir, '/usr/bin', '/bin'].join(delimiter),
      ZDOTDIR: zshHookDir,
      BASH_ENV: bashHookFile,
      WORKMATE_ORIG_BASH_ENV: origBashEnv,
    }
    delete baseEnv.WORKMATE_ORIG_ZDOTDIR
    delete baseEnv.WORKMATE_IDENTITY_BYPASS_SHIMS

    // 1) When zsh is available on the host (macOS / zsh-equipped Linux), verify both
    //    non-login (`zsh -c`) and login (`zsh -lc`, which runs `/etc/zprofile` path_helper on macOS)
    //    preserve user dotfiles while keeping `identity-shims` at the front of PATH.
    const zshBin = ['/bin/zsh', '/usr/bin/zsh'].find((p) => existsSync(p))
    if (zshBin) {
      const zshNonLogin = await spawnAsync(
        zshBin,
        ['-c', 'echo "ZSHENV=${USER_ZSHENV_LOADED:-0}|TOOL=$(demo-tool)"'],
        baseEnv,
      )
      expect(zshNonLogin.status).toBe(0)
      expect(zshNonLogin.stdout.trim()).toBe('ZSHENV=1|TOOL=FROM_SHIM')

      const zshLogin = await spawnAsync(
        zshBin,
        ['-lc', 'echo "ZPROFILE=${USER_ZPROFILE_LOADED:-0}|TOOL=$(demo-tool)"'],
        baseEnv,
      )
      expect(zshLogin.status).toBe(0)
      expect(zshLogin.stdout.trim()).toBe('ZPROFILE=1|TOOL=FROM_SHIM')

      const zshBypass = await spawnAsync(zshBin, ['-lc', 'demo-tool'], {
        ...baseEnv,
        PATH: [fakeHostBinDir, '/usr/bin', '/bin'].join(delimiter),
        WORKMATE_IDENTITY_BYPASS_SHIMS: '1',
      })
      expect(zshBypass.status).toBe(0)
      expect(zshBypass.stdout.trim()).toBe('FROM_HOST')
    } else {
      expect(existsSync(join(zshHookDir, '.zshenv'))).toBe(true)
      expect(existsSync(join(zshHookDir, '.zprofile'))).toBe(true)
      expect(existsSync(join(zshHookDir, '.zshrc'))).toBe(true)
    }

    // 2) Non-interactive `bash -c` (available on both Linux CI and macOS): sources user's BASH_ENV,
    //    keeps shim first by default, and respects `WORKMATE_IDENTITY_BYPASS_SHIMS=1`.
    const bashBin = ['/bin/bash', '/usr/bin/bash'].find((p) => existsSync(p)) ?? 'bash'
    const bashRun = await spawnAsync(
      bashBin,
      ['-c', 'echo "BASHENV=${USER_BASHENV_LOADED:-0}|TOOL=$(demo-tool)"'],
      baseEnv,
    )
    expect(bashRun.status).toBe(0)
    expect(bashRun.stdout.trim()).toBe('BASHENV=1|TOOL=FROM_SHIM')

    const bashBypass = await spawnAsync(bashBin, ['-c', 'demo-tool'], {
      ...baseEnv,
      PATH: [fakeHostBinDir, '/usr/bin', '/bin'].join(delimiter),
      WORKMATE_IDENTITY_BYPASS_SHIMS: '1',
    })
    expect(bashBypass.status).toBe(0)
    expect(bashBypass.stdout.trim()).toBe('FROM_HOST')
  })

  it('extracts nested *_auth / *Auth identity labels and detects unauthenticated status generically in verifyAuth', async () => {
    let phase: 'ready' | 'camel' | 'need_login' = 'ready'
    const mockRunner: SandboxCommandRunner = async (cmd, args) => {
      if (cmd === 'corp-authed' && args.includes('status')) {
        if (phase === 'ready') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              status: 'success',
              data: {
                authenticated: true,
                profile: 'alex-chen',
                cloud_auth: {
                  status: 'ready',
                  identity: { username: 'alex.dev' },
                },
              },
            }),
            stderr: '',
          }
        }
        if (phase === 'camel') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              status: 'success',
              data: {
                authenticated: true,
                workspaceAuth: {
                  status: 'ready',
                  identity: { username: 'alex.camel' },
                },
              },
            }),
            stderr: '',
          }
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            status: 'success',
            data: {
              sso_auth: {
                status: 'need_login',
                hint: 'please sign in again',
              },
            },
          }),
          stderr: '',
        }
      }
      return { exitCode: 1, stdout: '', stderr: 'unexpected' }
    }

    const { db, service } = createHarness({ commandRunner: mockRunner })
    try {
      service.updateConfig({ enabled: true })
      service.upsertTool({
        name: 'corp-authed',
        enabled: true,
        mode: 'profile-env',
        profileEnvKey: 'CORP_PROFILE',
        authStatusArgs: ['--json', 'auth', 'status'],
      })
      service.ensureMember({ unionId: 'on_alex', displayName: 'Alex Chen' })

      const authedVerify = await service.verifyAuth({
        unionIdOrSlug: 'on_alex',
        toolName: 'corp-authed',
      })
      expect(authedVerify.ok).toBe(true)
      expect(authedVerify.authorized).toBe(true)
      expect(authedVerify.status).toBe('authorized')
      expect(authedVerify.accountLabel).toBe('alex.dev')

      phase = 'camel'
      const camelVerify = await service.verifyAuth({
        unionIdOrSlug: 'on_alex',
        toolName: 'corp-authed',
      })
      expect(camelVerify.authorized).toBe(true)
      expect(camelVerify.accountLabel).toBe('alex.camel')

      phase = 'need_login'
      const unauthVerify = await service.verifyAuth({
        unionIdOrSlug: 'on_alex',
        toolName: 'corp-authed',
      })
      expect(unauthVerify.authorized).toBe(false)
      expect(unauthVerify.status).toBe('expired')
      expect(unauthVerify.message).toContain('please sign in again')
    } finally {
      service.dispose()
      db.close()
    }
  })

  it('does not falsely fail completeAuth when outer login_status is authorized alongside an optional unauthenticated *_auth section, while blocking envelope-only pending *_auth', async () => {
    let mode: 'pending_nested' | 'outer_ok_optional_unauth' = 'pending_nested'
    const mockRunner: SandboxCommandRunner = async (cmd, args) => {
      if (cmd === 'corp-multi' && args.includes('--begin')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            status: 'success',
            data: {
              complete_token: 'tok-multi-1',
              verification_uri_complete: 'https://auth.example.com/multi',
            },
          }),
          stderr: '',
        }
      }
      if (cmd === 'corp-multi' && args.includes('--complete')) {
        if (mode === 'pending_nested') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              status: 'success',
              data: {
                status: 'ok',
                cloud_auth: { status: 'need_login' },
              },
            }),
            stderr: '',
          }
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            status: 'success',
            data: {
              login_status: 'success',
              cloud_auth: { status: 'ready', identity: { username: 'alex.multi' } },
              optional_auth: { status: 'not_logged_in' },
            },
          }),
          stderr: '',
        }
      }
      return { exitCode: 1, stdout: '', stderr: 'unexpected' }
    }

    const { db, service } = createHarness({ commandRunner: mockRunner })
    try {
      service.updateConfig({ enabled: true })
      service.upsertTool({
        name: 'corp-multi',
        enabled: true,
        mode: 'profile-env',
        profileEnvKey: 'CORP_PROFILE',
        authBeginArgs: ['--json', 'auth', 'login', '--begin'],
        authCompleteArgs: ['--json', 'auth', 'login', '--complete', '${TOKEN}'],
      })
      service.ensureMember({ unionId: 'on_alex', displayName: 'Alex Chen' })
      await service.beginAuth({ unionIdOrSlug: 'on_alex', toolName: 'corp-multi' })

      const pendingRes = await service.completeAuth({
        unionIdOrSlug: 'on_alex',
        toolName: 'corp-multi',
      })
      expect(pendingRes.authorized).toBe(false)
      expect(pendingRes.status).toBe('pending')

      mode = 'outer_ok_optional_unauth'
      const okRes = await service.completeAuth({
        unionIdOrSlug: 'on_alex',
        toolName: 'corp-multi',
      })
      expect(okRes.authorized).toBe(true)
      expect(okRes.status).toBe('authorized')
      expect(okRes.accountLabel).toBe('alex.multi')
    } finally {
      service.dispose()
      db.close()
    }
  })

  it('defers cross-sender mid-turn steer to the per-sender queue instead of tainting active member turns', async () => {
    const { db, service } = createHarness()
    try {
      service.updateConfig({ enabled: true, splitBatchBySender: true })
      service.ensureMember({ unionId: 'on_alice', displayName: 'Alice' })
      service.markGrantAuthorized({ unionIdOrSlug: 'on_alice', toolName: 'lark-cli', accountLabel: 'Alice' })

      const registry = new TurnStateRegistry({
        store: {
          recordEvent: vi.fn(),
          upsertPendingTurn: vi.fn(),
          deletePendingTurn: vi.fn(),
        } as never,
      })

      const bot = makeTestBot()
      const aliceMsg: InboundLarkMessage = {
        botId: bot.id,
        larkAppId: bot.larkAppId,
        chatId: 'oc_team',
        chatType: 'group',
        messageId: 'om_alice_1',
        msgType: 'text',
        senderOpenId: 'ou_alice',
        senderUnionId: 'on_alice',
        senderType: 'user',
        text: '请查文档',
        rawContent: '{}',
        mentions: [],
        imageKeys: [],
        createTimeMs: Date.now(),
      }
      const bobMsg: InboundLarkMessage = {
        ...aliceMsg,
        messageId: 'om_bob_1',
        senderOpenId: 'ou_bob',
        senderUnionId: 'on_bob',
        text: '我也顺便问一句',
      }
      const aliceFollowupMsg: InboundLarkMessage = {
        ...aliceMsg,
        messageId: 'om_alice_2',
        text: '补充一下要看近7天',
      }

      const aliceTurnCtx = buildExecutingTurnContext(
        bot,
        aliceMsg,
        {
          action: 'agent',
          trigger: 'mention',
          routeKey: 'cli_test_alpha:oc_team:om_alice_1',
          replyMode: 'new-topic',
          sessionMode: 'thread',
          workingDir: '/Users/demo/project',
          workspaceName: 'project',
          agentPreset: 'codex',
          turnReminders: [],
          userText: aliceMsg.text,
          promptText: aliceMsg.text,
          useCard: false,
          sendIntermediateMessages: false,
          allowSilentEmptyReply: false,
          autoCloseAfterCompletion: false,
        },
        '研发群',
        'Alice',
      )
      registry.registerExecutingTurnContext('sess-steer-1', aliceTurnCtx)

      const trySteerActiveTurn = vi.fn(async () => 'steered' as const)
      const host = {
        identity: service,
        sessions: { getActor: vi.fn(() => ({ state: 'running' })) },
        store: { recordEvent: vi.fn() },
        isDisposed: () => false,
      } as never
      const hydrator = {
        buildMidTurnSteerContent: vi.fn(async () => [{ type: 'text', text: 'steer payload' }]),
        recordSentLarkMessage: vi.fn(),
      } as never
      const transport = {
        addReaction: vi.fn(async () => undefined),
        removeReaction: vi.fn(async () => undefined),
      } as never
      const baseDecision = {
        action: 'agent' as const,
        trigger: 'active-thread' as const,
        routeKey: 'cli_test_alpha:oc_team:om_alice_1',
        replyMode: 'new-topic' as const,
        sessionMode: 'thread' as const,
        workingDir: '/Users/demo/project',
        workspaceName: 'project',
        agentPreset: 'codex',
        turnReminders: [],
        userText: '补充',
        promptText: '补充',
        useCard: false,
        sendIntermediateMessages: false,
        allowSilentEmptyReply: false,
        autoCloseAfterCompletion: false,
        steerMode: 'auto' as const,
      }

      // 1. Different sender (Bob) is deferred (returns false) without invoking steer or tainting Alice's turn
      const bobSteered = await attemptMidTurnSteer({
        host,
        registry,
        hydrator,
        bot,
        transport,
        msg: bobMsg,
        decision: { ...baseDecision, steerMode: 'explicit' },
        acquired: {
          sessionId: 'sess-steer-1',
          isNew: false,
          agent: { status: 'running', session: { id: 'sess-steer-1' }, trySteerActiveTurn },
        } as never,
        selfItem: { traceId: 't-bob', msg: bobMsg, decision: baseDecision } as never,
        activeTurn: { settled: false, reactionRemoved: false } as never,
        isRecovery: false,
      })
      expect(bobSteered).toBe(false)
      expect(trySteerActiveTurn).not.toHaveBeenCalled()
      expect(registry.getExecutingTurnContext('sess-steer-1')?.batchSenderUnionIds).toEqual(['on_alice'])
      expect((host as { store: { recordEvent: ReturnType<typeof vi.fn> } }).store.recordEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'lifecycle',
          sessionId: 'sess-steer-1',
          summary: expect.stringContaining('跨成员身份隔离'),
        }),
      )
      expect(
        (transport as { addReaction: ReturnType<typeof vi.fn> }).addReaction,
      ).toHaveBeenCalledWith(bobMsg.messageId, STEER_QUEUED_REACTION_EMOJI)

      // 2. Same sender (Alice) succeeds with mid-turn steer and remains a single untainted actor
      const aliceSteer = {
        host,
        registry,
        hydrator,
        bot,
        transport,
        msg: aliceFollowupMsg,
        decision: baseDecision,
        acquired: {
          sessionId: 'sess-steer-1',
          isNew: false,
          agent: { status: 'running', session: { id: 'sess-steer-1' }, trySteerActiveTurn },
        } as never,
        selfItem: { traceId: 't-alice-2', msg: aliceFollowupMsg, decision: baseDecision } as never,
        activeTurn: { settled: false, reactionRemoved: false } as never,
        isRecovery: false,
      }
      expect(await attemptMidTurnSteer(aliceSteer)).toBe(true)
      expect(trySteerActiveTurn).toHaveBeenCalledTimes(1)
      expect(registry.getExecutingTurnContext('sess-steer-1')?.batchSenderUnionIds).toEqual(['on_alice'])

      // A late answer remains a single, isolated delivery even with ordinary splitting off.
      service.updateConfig({ splitBatchBySender: false })
      registry.registerExecutingTurnContext('sess-steer-1', {
        ...aliceTurnCtx, senderType: 'bot', batchAllHuman: false, batchAllBot: true,
        questionMember: { openId: 'ou_alice', unionId: 'on_alice' },
      })
      expect(await attemptMidTurnSteer(aliceSteer)).toBe(false)
      expect(trySteerActiveTurn).toHaveBeenCalledTimes(1)
    } finally {
      service.dispose()
      db.close()
    }
  })

  it('auto-completes pending remote auth in background without manual /auth complete and notifies via DM', async () => {
    let larkProbeCount = 0
    let corpProbeCount = 0
    const runner: SandboxCommandRunner = async (command, args) => {
      if (command === 'lark-cli' && args[0] === 'config' && args[1] === 'init') {
        return { exitCode: 0, stdout: 'ok', stderr: '' }
      }
      if (command === 'lark-cli' && args.includes('--no-wait')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            verification_uri_complete: 'https://lark.example.com/auth?c=AUTO1',
            user_code: 'AUTO-1',
            device_code: 'dev-auto-1',
            expires_in: 600,
          }),
          stderr: '',
        }
      }
      if (command === 'lark-cli' && args.includes('--device-code')) {
        larkProbeCount += 1
        if (larkProbeCount < 2) {
          return { exitCode: 1, stdout: '', stderr: 'authorization_pending' }
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({ authenticated: true, name: 'Alex Chen' }),
          stderr: '',
        }
      }
      if (command === 'corp-cli' && args.includes('--begin')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            verification_url: 'https://corp.example.com/auth?c=AUTO2',
            complete_token: 'tok-auto-2',
            expires_in: 600,
          }),
          stderr: '',
        }
      }
      if (command === 'corp-cli' && args.includes('--complete')) {
        corpProbeCount += 1
        if (corpProbeCount < 2) {
          return { exitCode: 1, stdout: '', stderr: 'authorization_pending' }
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({ authenticated: true, username: 'alex.dev' }),
          stderr: '',
        }
      }
      if (command === 'corp-cli' && args.includes('get-repo-jwt')) {
        return { exitCode: 0, stdout: 'jwt-auto-ok', stderr: '' }
      }
      return { exitCode: 1, stdout: '', stderr: 'unexpected' }
    }

    const { db, service } = createHarness({
      commandRunner: runner,
      resolveLarkAppCredentials: () => ({ appId: 'cli_auto', appSecret: 'sec_auto', brand: 'feishu' }),
      autoComplete: {
        initialDelayMs: 15,
        pollIntervalMs: 15,
        maxDurationMs: 2_000,
      },
    })
    try {
      service.updateConfig({ enabled: true })
      service.upsertTool({
        name: 'corp-cli',
        enabled: true,
        mode: 'profile-env',
        profileEnvKey: 'CORP_PROFILE',
        authBeginArgs: ['--json', 'auth', 'login', '--begin'],
        authCompleteArgs: ['--json', 'auth', 'login', '--complete', '${TOKEN}'],
      })
      service.upsertTool({
        name: 'repo-cli',
        enabled: true,
        mode: 'token-exchange',
        targetEnvKey: 'REPO_JWT',
        exchangeSourceTool: 'corp-cli',
        exchangeArgs: ['auth', 'get-repo-jwt'],
      })

      const dms: Array<{ openId: string; text: string }> = []
      const groupReplies: string[] = []
      await handleIdentitySlashAuth(service, {
        bot: makeTestBot(),
        isGroupChat: true,
        senderOpenId: 'ou_alex',
        senderUnionId: 'on_alex',
        senderName: 'Alex Chen',
        senderType: 'user',
        args: 'all',
        reply: async (t) => {
          groupReplies.push(t)
        },
        sendDirectMessage: async (openId, text) => {
          dms.push({ openId, text })
        },
      })

      // 1st DM carries the auth links; background watcher is now active
      expect(dms).toHaveLength(1)
      expect(groupReplies[0]).toContain('无需回群手动回复')

      // Wait for background auto-completer to finish both tools + linked repo-cli without any manual /auth complete
      await vi.waitFor(
        () => {
          expect(dms).toHaveLength(2)
        },
        { timeout: 2_000 },
      )

      expect(dms[1]!.text).toContain('授权已自动生效')
      expect(dms[1]!.text).toContain('lark-cli')
      expect(dms[1]!.text).toContain('corp-cli')
      expect(dms[1]!.text).toContain('repo-cli')
      expect(service.activeAutoCompleteCount).toBe(0)

      const memberView = service.getMemberView('on_alex')
      const statusOf = (name: string) => memberView?.grants.find((g) => g.toolName === name)?.status
      expect(statusOf('lark-cli')).toBe('authorized')
      expect(statusOf('corp-cli')).toBe('authorized')
      expect(statusOf('repo-cli')).toBe('authorized')

      // Pending background probes must NOT spam identity_audit_events (only 1 auth_complete per completed tool)
      const completeAudits = service
        .listAuditEvents({ unionId: 'on_alex', limit: 50 })
        .filter((e) => e.action === 'auth_complete')
      expect(completeAudits).toHaveLength(2)
    } finally {
      service.dispose()
      db.close()
    }
  })

  it('supports per-member gitdir/remote override rules and respects repo-local .git/config via real git', async () => {
    const { db, service, executingTurns } = createHarness()
    try {
      service.updateConfig({ enabled: true })
      service.ensureMember({
        unionId: 'on_alice',
        slug: 'alice',
        displayName: 'Alice',
        gitName: 'Alice Corp',
        gitEmail: 'alice-work@example.com',
      })
      service.ensureMember({
        unionId: 'on_bob',
        slug: 'bob',
        displayName: 'Bob',
        gitName: 'Bob Corp',
        gitEmail: 'bob-work@example.com',
      })

      // Create 4 real temporary git repositories to verify actual Git precedence
      const hostGitEnv: NodeJS.ProcessEnv = {
        ...process.env,
        PATH: stripShimsDirFromPath(process.env.PATH, process.env.WORKMATE_IDENTITY_SHIMS_DIR ?? ''),
      }
      const baseDir = makeTempDir('wm-git-rules-')
      const corpRepo = join(baseDir, 'corp-service')
      const ossRepo = join(baseDir, 'workmate-oss')
      const remoteRepo = join(baseDir, 'remote-github-repo')
      const localOverrideRepo = join(baseDir, 'private-local-config')
      for (const dir of [corpRepo, ossRepo, remoteRepo, localOverrideRepo]) {
        mkdirSync(dir, { recursive: true })
        const initRes = await spawnAsync('git', ['-C', dir, 'init', '-b', 'main'], hostGitEnv)
        expect(initRes.status).toBe(0)
      }
      // Configure remote URL on remoteRepo
      expect(
        (
          await spawnAsync(
            'git',
            ['-C', remoteRepo, 'remote', 'add', 'origin', 'https://github.com/demo/app.git'],
            hostGitEnv,
          )
        ).status,
      ).toBe(0)
      // Configure repo-local user.name/email on localOverrideRepo
      expect(
        (
          await spawnAsync(
            'git',
            ['-C', localOverrideRepo, 'config', '--local', 'user.name', 'Private Local'],
            hostGitEnv,
          )
        ).status,
      ).toBe(0)
      expect(
        (
          await spawnAsync(
            'git',
            ['-C', localOverrideRepo, 'config', '--local', 'user.email', 'private.local@example.com'],
            hostGitEnv,
          )
        ).status,
      ).toBe(0)

      // Add per-member Git rules via Feishu `/auth git set` for Alice (directory rule + remote rule)
      const slashReplies: string[] = []
      const runSlash = async (args: string) => {
        slashReplies.length = 0
        await handleIdentitySlashAuth(service, {
          bot: makeTestBot(),
          isGroupChat: false,
          senderOpenId: 'ou_alice',
          senderUnionId: 'on_alice',
          senderName: 'Alice',
          senderType: 'user',
          args,
          reply: async (t) => {
            slashReplies.push(t)
          },
        })
      }

      await runSlash(`git set oss-dir ${ossRepo} AliceOSS alice.oss@example.com`)
      expect(slashReplies[0]).toContain('oss-dir')
      await runSlash('git set gh-remote https://github.com/** AliceGH alice.gh@example.com')
      expect(slashReplies[0]).toContain('gh-remote')

      // `/auth git list` lists rules without echoing raw email addresses into Feishu chat
      await runSlash('git list')
      expect(slashReplies[0]).toContain('Alice Corp')
      expect(slashReplies[0]).toContain('oss-dir')
      expect(slashReplies[0]).toContain('gh-remote')
      expect(slashReplies[0]).not.toContain('alice-work@example.com')
      expect(slashReplies[0]).not.toContain('alice.oss@example.com')

      const makeGitEnv = async (sessionId: string, unionId: string, openId: string) => {
        executingTurns.set(sessionId, {
          botId: 'bot-alpha',
          larkAppId: 'cli_test_alpha',
          chatId: 'oc_team',
          chatType: 'group',
          trigger: 'mention',
          senderOpenId: openId,
          senderUnionId: unionId,
          senderType: 'user',
          routeKey: `r-${sessionId}`,
          messageId: `m-${sessionId}`,
          replyMode: 'new-topic',
          replyInThread: true,
        })
        const resolved = await service.resolveForExecution({ toolName: 'git', sessionId })
        expect(resolved.allowed).toBe(true)
        const env: NodeJS.ProcessEnv = {
          ...hostGitEnv,
          // Inject stale host author env vars to prove `envUnset` strips them
          GIT_AUTHOR_NAME: 'Host Owner',
          GIT_AUTHOR_EMAIL: 'host@example.com',
        }
        for (const k of resolved.envUnset ?? []) delete env[k]
        Object.assign(env, resolved.envSet ?? {})
        return env
      }

      const aliceEnv = await makeGitEnv('sess-git-alice', 'on_alice', 'ou_alice')
      const bobEnv = await makeGitEnv('sess-git-bob', 'on_bob', 'ou_bob')

      // 1. Default corp repo -> Alice's default corp identity
      const corpIdent = await spawnAsync('git', ['-C', corpRepo, 'var', 'GIT_AUTHOR_IDENT'], aliceEnv)
      expect(corpIdent.status).toBe(0)
      expect(corpIdent.stdout).toContain('Alice Corp <alice-work@example.com>')

      // 2. Directory-matched ossRepo -> Alice gets AliceOSS, while Bob in the EXACT same repo gets Bob Corp (zero leakage!)
      const ossAliceIdent = await spawnAsync('git', ['-C', ossRepo, 'var', 'GIT_AUTHOR_IDENT'], aliceEnv)
      expect(ossAliceIdent.status).toBe(0)
      expect(ossAliceIdent.stdout).toContain('AliceOSS <alice.oss@example.com>')

      const ossBobIdent = await spawnAsync('git', ['-C', ossRepo, 'var', 'GIT_AUTHOR_IDENT'], bobEnv)
      expect(ossBobIdent.status).toBe(0)
      expect(ossBobIdent.stdout).toContain('Bob Corp <bob-work@example.com>')

      // 3. Linked worktree under ossRepo/.worktrees/feat-1 ALSO matches Alice's `gitdir` rule!
      writeFileSync(join(ossRepo, 'README.md'), 'hello\n')
      expect((await spawnAsync('git', ['-C', ossRepo, 'add', '.'], aliceEnv)).status).toBe(0)
      expect((await spawnAsync('git', ['-C', ossRepo, 'commit', '-m', 'init'], aliceEnv)).status).toBe(0)
      const wtDir = join(ossRepo, '.worktrees', 'feat-1')
      expect((await spawnAsync('git', ['-C', ossRepo, 'worktree', 'add', wtDir, '-b', 'feat-1'], aliceEnv)).status).toBe(0)
      const wtIdent = await spawnAsync('git', ['-C', wtDir, 'var', 'GIT_AUTHOR_IDENT'], aliceEnv)
      expect(wtIdent.status).toBe(0)
      expect(wtIdent.stdout).toContain('AliceOSS <alice.oss@example.com>')

      // 4. Remote-matched repo -> Alice gets AliceGH
      const remoteIdent = await spawnAsync('git', ['-C', remoteRepo, 'var', 'GIT_AUTHOR_IDENT'], aliceEnv)
      expect(remoteIdent.status).toBe(0)
      expect(remoteIdent.stdout).toContain('AliceGH <alice.gh@example.com>')

      // 5. Repo with local `.git/config` -> Git respects local config instead of forcing env overrides
      const localIdent = await spawnAsync('git', ['-C', localOverrideRepo, 'var', 'GIT_AUTHOR_IDENT'], aliceEnv)
      expect(localIdent.status).toBe(0)
      expect(localIdent.stdout).toContain('Private Local <private.local@example.com>')

      // 6. Removing rule via `/auth git rm` prunes rule file and restores default corp identity
      await runSlash('git rm oss-dir')
      expect(slashReplies[0]).toContain('已删除')
      const afterRemoveEnv = await makeGitEnv('sess-git-alice-2', 'on_alice', 'ou_alice')
      const afterRemoveIdent = await spawnAsync('git', ['-C', ossRepo, 'var', 'GIT_AUTHOR_IDENT'], afterRemoveEnv)
      expect(afterRemoveIdent.status).toBe(0)
      expect(afterRemoveIdent.stdout).toContain('Alice Corp <alice-work@example.com>')
    } finally {
      service.dispose()
      db.close()
    }
  })

  it('self-heals stale expired token-exchange grants once runtime exchange succeeds', async () => {
    let exchangeAttempts = 0
    const mockRunner: SandboxCommandRunner = async (cmd, args) => {
      if (cmd === 'corp-cli' && args.includes('get-jwt')) {
        exchangeAttempts += 1
        if (exchangeAttempts === 1) {
          return { exitCode: 1, stdout: '', stderr: 'Not authenticated' }
        }
        return { exitCode: 0, stdout: 'jwt_self_healed_token\n', stderr: '' }
      }
      return { exitCode: 0, stdout: JSON.stringify({ authenticated: true }), stderr: '' }
    }

    const { db, service, executingTurns } = createHarness({ commandRunner: mockRunner })
    try {
      service.updateConfig({ enabled: true })
      service.upsertTool({
        name: 'corp-cli',
        enabled: true,
        mode: 'profile-env',
        profileEnvKey: 'CORP_PROFILE',
      })
      service.upsertTool({
        name: 'code-cli',
        enabled: true,
        mode: 'token-exchange',
        exchangeSourceTool: 'corp-cli',
        targetEnvKey: 'CODE_JWT',
        exchangeArgs: ['get-jwt'],
      })
      service.ensureMember({ unionId: 'on_sam', displayName: 'Sam' })
      service.markGrantAuthorized({ unionIdOrSlug: 'on_sam', toolName: 'corp-cli' })

      // 1. First verify fails transiently and records `expired`
      const initialVerify = await service.verifyAuth({
        unionIdOrSlug: 'on_sam',
        toolName: 'code-cli',
      })
      expect(initialVerify.authorized).toBe(false)
      expect(initialVerify.status).toBe('expired')
      expect(service.repo.getGrant('on_sam', 'code-cli')?.status).toBe('expired')

      // 2. Subsequent runtime resolve succeeds via authorized source tool and auto-heals grant back to `authorized`
      executingTurns.set('sess-self-heal', {
        botId: 'bot-alpha',
        larkAppId: 'cli_test_alpha',
        chatId: 'oc_team',
        chatType: 'group',
        trigger: 'mention',
        senderOpenId: 'ou_sam',
        senderUnionId: 'on_sam',
        senderType: 'user',
        routeKey: 'r-self-heal',
        messageId: 'm-self-heal',
        replyMode: 'new-topic',
        replyInThread: true,
      })

      const resolved = await service.resolveForExecution({
        toolName: 'code-cli',
        sessionId: 'sess-self-heal',
      })
      expect(resolved.allowed).toBe(true)
      expect(resolved.envSet?.CODE_JWT).toBe('jwt_self_healed_token')

      const healedGrant = service.repo.getGrant('on_sam', 'code-cli')
      expect(healedGrant?.status).toBe('authorized')
      expect(healedGrant?.authMeta?.lastMessage).toContain('自动恢复授权状态')
    } finally {
      service.dispose()
      db.close()
    }
  })

  it('retries linked token-exchange verification once after short backoff when source auth just completed', async () => {
    let exchangeCalls = 0
    const mockRunner: SandboxCommandRunner = async (cmd, args) => {
      if (cmd === 'corp-cli' && args.includes('--complete')) {
        return { exitCode: 0, stdout: JSON.stringify({ authenticated: true, user: 'sam.dev' }), stderr: '' }
      }
      if (cmd === 'corp-cli' && args.includes('get-jwt')) {
        exchangeCalls += 1
        if (exchangeCalls === 1) {
          return { exitCode: 1, stdout: '', stderr: 'Not authenticated' }
        }
        return { exitCode: 0, stdout: 'jwt_after_retry\n', stderr: '' }
      }
      if (cmd === 'corp-cli' && args.includes('--begin')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            verification_url: 'https://example.com/auth',
            complete_token: 'tok_retry_1',
          }),
          stderr: '',
        }
      }
      return { exitCode: 0, stdout: '', stderr: '' }
    }

    const { db, service } = createHarness({
      commandRunner: mockRunner,
      linkedVerifyRetryDelayMs: 5,
    })
    try {
      service.updateConfig({ enabled: true })
      service.upsertTool({
        name: 'corp-cli',
        enabled: true,
        mode: 'profile-env',
        profileEnvKey: 'CORP_PROFILE',
        authBeginArgs: ['--json', 'auth', 'login', '--begin'],
        authCompleteArgs: ['--json', 'auth', 'login', '--complete', '${TOKEN}'],
      })
      service.upsertTool({
        name: 'code-cli',
        enabled: true,
        mode: 'token-exchange',
        exchangeSourceTool: 'corp-cli',
        targetEnvKey: 'CODE_JWT',
        exchangeArgs: ['get-jwt'],
      })
      service.ensureMember({ unionId: 'on_sam_retry', displayName: 'Sam Retry' })
      await service.beginAuth({ unionIdOrSlug: 'on_sam_retry', toolName: 'corp-cli' })

      const batch = await service.completeAuthAll({ unionIdOrSlug: 'on_sam_retry' })
      expect(batch.ok).toBe(true)
      expect(exchangeCalls).toBe(2)
      expect(service.repo.getGrant('on_sam_retry', 'code-cli')?.status).toBe('authorized')
    } finally {
      service.dispose()
      db.close()
    }
  })

  it('does not falsely authorize exit-0 pending auth complete payloads and keeps auto-completer polling until success', async () => {
    let completePolls = 0
    let exchangeCalls = 0
    const mockRunner: SandboxCommandRunner = async (cmd, args) => {
      if (cmd === 'corp-cli' && args.includes('--begin')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            status: 'success',
            data: {
              message: 'Login challenge created',
              login_status: 'pending',
              complete_token: 'tok-pending-1',
              verification_uri_complete: 'https://auth.example.com/approve?c=1',
            },
          }),
          stderr: '',
        }
      }
      if (cmd === 'corp-cli' && args.includes('--complete')) {
        completePolls += 1
        if (completePolls <= 2) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              status: 'success',
              data: {
                status: 'pending',
                login_status: 'pending',
                already_completed: false,
              },
            }),
            stderr: '',
          }
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            status: 'success',
            data: {
              status: 'success',
              login_status: 'success',
              already_completed: false,
              authStatus: {
                authenticated: true,
                identity: { username: 'alex.dev' },
              },
            },
          }),
          stderr: '',
        }
      }
      if (cmd === 'corp-cli' && args.includes('get-jwt')) {
        exchangeCalls += 1
        return { exitCode: 0, stdout: 'exchanged-jwt-after-real-approval\n', stderr: '' }
      }
      return { exitCode: 0, stdout: '{}', stderr: '' }
    }

    const { db, service } = createHarness({
      commandRunner: mockRunner,
      autoComplete: { initialDelayMs: 5, pollIntervalMs: 5, maxDurationMs: 5_000 },
    })
    try {
      service.updateConfig({ enabled: true })
      service.upsertTool({
        name: 'corp-cli',
        enabled: true,
        mode: 'profile-env',
        profileEnvKey: 'CORP_PROFILE',
        isolateHome: false,
        authBeginArgs: ['--json', 'auth', 'login', '--begin'],
        authCompleteArgs: ['--json', 'auth', 'login', '--complete', '${TOKEN}'],
        authStatusArgs: ['--json', 'auth', 'status'],
      })
      service.upsertTool({
        name: 'code-cli',
        enabled: true,
        mode: 'token-exchange',
        exchangeSourceTool: 'corp-cli',
        targetEnvKey: 'CODE_JWT',
        exchangeArgs: ['get-jwt'],
      })

      service.ensureMember({ unionId: 'on_alex_pending', displayName: 'Alex Pending' })
      const began = await service.beginAuth({
        unionIdOrSlug: 'on_alex_pending',
        toolName: 'corp-cli',
      })
      expect(began.status).toBe('pending')

      // Manual complete while still pending must NOT mark authorized
      const firstManual = await service.completeAuth({
        unionIdOrSlug: 'on_alex_pending',
        toolName: 'corp-cli',
      })
      expect(firstManual.authorized).toBe(false)
      expect(firstManual.status).toBe('pending')
      expect(service.repo.getGrant('on_alex_pending', 'corp-cli')?.status).toBe('pending')
      expect(exchangeCalls).toBe(0)

      // Background auto-completer polls through remaining pending response and finishes on poll #3
      const notifications: string[] = []
      service.watchPendingAuth({
        unionId: 'on_alex_pending',
        toolNames: ['corp-cli'],
        notify: async (text) => {
          notifications.push(text)
        },
      })

      await vi.waitFor(
        () => {
          expect(notifications).toHaveLength(1)
        },
        { timeout: 3_000 },
      )
      expect(completePolls).toBe(3)
      expect(exchangeCalls).toBe(1)
      const corpGrant = service.repo.getGrant('on_alex_pending', 'corp-cli')
      expect(corpGrant?.status).toBe('authorized')
      expect(corpGrant?.authMeta?.accountLabel).toBe('alex.dev')
      expect(service.repo.getGrant('on_alex_pending', 'code-cli')?.status).toBe('authorized')
      expect(notifications[0]).toContain('已自动生效')
      expect(notifications[0]).toContain('alex.dev')
    } finally {
      service.dispose()
      db.close()
    }
  })

  it('stops auto-completer immediately on exit-0 terminal auth failure (expired/denied) and recognizes already_authenticated on begin', async () => {
    let completePolls = 0
    const mockRunner: SandboxCommandRunner = async (cmd, args) => {
      if (cmd === 'corp-cli' && args.includes('--begin')) {
        if (completePolls === 0) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              status: 'success',
              data: {
                login_status: 'pending',
                complete_token: 'tok-exp-1',
                verification_uri_complete: 'https://auth.example.com/exp',
              },
            }),
            stderr: '',
          }
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            status: 'success',
            data: {
              status: 'ready',
              login_status: 'success',
              already_authenticated: true,
              identity: { username: 'sam.ready' },
            },
          }),
          stderr: '',
        }
      }
      if (cmd === 'corp-cli' && args.includes('--complete')) {
        completePolls += 1
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            status: 'success',
            data: {
              status: 'expired',
              login_status: 'expired',
              already_completed: false,
            },
          }),
          stderr: '',
        }
      }
      return { exitCode: 0, stdout: '{}', stderr: '' }
    }

    const { db, service } = createHarness({
      commandRunner: mockRunner,
      autoComplete: { initialDelayMs: 5, pollIntervalMs: 5, maxDurationMs: 5_000 },
    })
    try {
      service.updateConfig({ enabled: true })
      service.upsertTool({
        name: 'corp-cli',
        enabled: true,
        mode: 'profile-env',
        profileEnvKey: 'CORP_PROFILE',
        isolateHome: false,
        authBeginArgs: ['--json', 'auth', 'login', '--begin'],
        authCompleteArgs: ['--json', 'auth', 'login', '--complete', '${TOKEN}'],
      })

      service.ensureMember({ unionId: 'on_sam_exp', displayName: 'Sam Exp' })
      await service.beginAuth({ unionIdOrSlug: 'on_sam_exp', toolName: 'corp-cli' })

      const notifications: string[] = []
      service.watchPendingAuth({
        unionId: 'on_sam_exp',
        toolNames: ['corp-cli'],
        notify: async (text) => {
          notifications.push(text)
        },
      })

      await vi.waitFor(
        () => {
          expect(notifications).toHaveLength(1)
        },
        { timeout: 3_000 },
      )
      expect(completePolls).toBe(1)
      expect(notifications[0]).toContain('授权未完成')
      expect(service.repo.getGrant('on_sam_exp', 'corp-cli')?.status).not.toBe('authorized')

      // Subsequent beginAuth returning already_authenticated=true resolves as authorized immediately
      const reBegin = await service.beginAuth({ unionIdOrSlug: 'on_sam_exp', toolName: 'corp-cli' })
      expect(reBegin.status).toBe('authorized')
      expect(service.repo.getGrant('on_sam_exp', 'corp-cli')?.status).toBe('authorized')
      expect(service.repo.getGrant('on_sam_exp', 'corp-cli')?.authMeta?.accountLabel).toBe('sam.ready')
    } finally {
      service.dispose()
      db.close()
    }
  })

  it('applies zero-credential Git/SSH isolation to helper subprocesses and cascades source reset/expiry to token-exchange tools', async () => {
    const capturedEnvs: NodeJS.ProcessEnv[] = []
    let sourceValid = true
    const mockRunner: SandboxCommandRunner = async (cmd, args, opts) => {
      capturedEnvs.push({ ...opts.env })
      if (cmd === 'corp-cli' && args.includes('status')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            status: 'success',
            data: {
              authenticated: sourceValid,
              ...(sourceValid ? { username: 'lin.dev' } : {}),
              provider_auth: { site: 'cn', status: sourceValid ? 'ready' : 'need_login' },
            },
          }),
          stderr: '',
        }
      }
      if (cmd === 'corp-cli' && args.includes('get-repo-jwt')) {
        return { exitCode: 0, stdout: 'member-scoped-repo-jwt\n', stderr: '' }
      }
      return { exitCode: 0, stdout: '', stderr: '' }
    }

    const { db, service, executingTurns } = createHarness({
      commandRunner: mockRunner,
      baseEnv: {
        ...process.env,
        SSH_AUTH_SOCK: '/tmp/host-operator-ssh-agent.sock',
        GIT_AUTHOR_NAME: 'Host Operator',
        GIT_AUTHOR_EMAIL: 'host@example.com',
      },
    })
    try {
      service.updateConfig({ enabled: true })
      service.upsertTool({
        name: 'corp-cli',
        enabled: true,
        mode: 'profile-env',
        profileEnvKey: 'CORP_PROFILE',
        isolateHome: false,
        authStatusArgs: ['--json', 'auth', 'status'],
      })
      service.upsertTool({
        name: 'repo-cli',
        enabled: true,
        mode: 'token-exchange',
        exchangeSourceTool: 'corp-cli',
        targetEnvKey: 'REPO_JWT',
        exchangeArgs: ['auth', 'get-repo-jwt'],
        isolateHome: true,
      })

      service.ensureMember({ unionId: 'on_lin_iso', slug: 'u-liniso', displayName: 'Lin Iso' })
      service.markGrantAuthorized({ unionIdOrSlug: 'on_lin_iso', toolName: 'corp-cli' })

      executingTurns.set('sess-lin-iso', {
        botId: 'bot-alpha',
        larkAppId: 'cli_test_alpha',
        chatId: 'oc_team',
        chatType: 'group',
        senderOpenId: 'ou_lin_iso',
        senderUnionId: 'on_lin_iso',
        senderType: 'user',
        batchAllHuman: true,
        batchSenderOpenIds: ['ou_lin_iso'],
        batchSenderUnionIds: ['on_lin_iso'],
        routeKey: 'r-lin-iso',
        messageId: 'om_lin_iso',
        replyMode: 'reply',
        replyInThread: false,
      })

      const verified = await service.verifyAuth({ unionIdOrSlug: 'on_lin_iso', toolName: 'repo-cli' })
      expect(verified.authorized).toBe(true)
      expect(capturedEnvs).toHaveLength(1)
      const helperEnv = capturedEnvs[0]!
      expect(helperEnv.CORP_PROFILE).toBe('u-liniso')
      expect(helperEnv.SSH_AUTH_SOCK).toBeUndefined()
      expect(helperEnv.GIT_AUTHOR_NAME).toBeUndefined()
      expect(helperEnv.GIT_AUTHOR_EMAIL).toBeUndefined()
      expect(helperEnv.GIT_CONFIG_NOSYSTEM).toBe('1')
      expect(helperEnv.GIT_TERMINAL_PROMPT).toBe('0')
      expect(helperEnv.GIT_CONFIG_GLOBAL).toBe(process.platform === 'win32' ? 'NUL' : '/dev/null')
      expect(helperEnv.GIT_SSH_COMMAND).toContain('IdentitiesOnly=yes')
      expect(helperEnv.GIT_SSH_COMMAND).toContain('IdentityAgent=none')
      expect(helperEnv.GIT_SSH_COMMAND).toContain('BatchMode=yes')

      // If source tool fails verification (becomes expired), downstream token-exchange tool is denied fail-closed
      sourceValid = false
      const failedSource = await service.verifyAuth({
        unionIdOrSlug: 'on_lin_iso',
        toolName: 'corp-cli',
      })
      expect(failedSource.authorized).toBe(false)
      expect(service.repo.getGrant('on_lin_iso', 'corp-cli')?.status).toBe('expired')

      const deniedDownstream = await service.resolveForExecution({
        toolName: 'repo-cli',
        sessionId: 'sess-lin-iso',
      })
      expect(deniedDownstream.allowed).toBe(false)
      expect(deniedDownstream.code).toBe('auth_required')
      expect(deniedDownstream.authHint).toBe('/auth corp-cli')

      // Re-authorize both and verify resetting source tool also clears downstream token-exchange grant
      service.markGrantAuthorized({ unionIdOrSlug: 'on_lin_iso', toolName: 'corp-cli' })
      service.markGrantAuthorized({ unionIdOrSlug: 'on_lin_iso', toolName: 'repo-cli' })
      const resetRes = service.resetMember('on_lin_iso', 'corp-cli')
      expect(resetRes.clearedGrants).toBe(2)
      expect(service.repo.getGrant('on_lin_iso', 'corp-cli')).toBeUndefined()
      expect(service.repo.getGrant('on_lin_iso', 'repo-cli')).toBeUndefined()
    } finally {
      service.dispose()
      db.close()
    }
  })

  it.each(['commonjs', 'module'])('auto-binds sandboxed gh per member and host under a %s package', async (parentType) => {
    const fixtureDir = makeTempDir('wm-fake-gh-')
    writeFileSync(join(fixtureDir, 'package.json'), JSON.stringify({ type: parentType }))
    const fakeBinDir = join(fixtureDir, 'bin')
    mkdirSync(fakeBinDir)
    // The extensionless gh uses require() regardless of the enclosing package type.
    writeFileSync(join(fakeBinDir, 'package.json'), JSON.stringify({ type: 'commonjs' }))

    const repoDir = makeTempDir('wm-gh-cred-repo-')
    const fakeGhPath = join(fakeBinDir, 'gh')
    const fakeGhScript = [
      '#!/usr/bin/env node',
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "if (process.argv[2] !== 'auth' || process.argv[3] !== 'git-credential' || process.argv[4] !== 'get') process.exit(2);",
      'const cfgDir = process.env.GH_CONFIG_DIR;',
      'if (!cfgDir) process.exit(3);',
      "const hostsFile = path.join(cfgDir, 'hosts.yml');",
      'if (!fs.existsSync(hostsFile)) process.exit(4);',
      "const stdin = fs.readFileSync(0, 'utf8');",
      "const hostMatch = /^host=(.+)$/m.exec(stdin);",
      'const reqHost = hostMatch ? hostMatch[1].trim() : "";',
      "const yaml = fs.readFileSync(hostsFile, 'utf8');",
      'let cur = "";',
      'const tokens = {};',
      'for (const line of yaml.split(/\\r?\\n/)) {',
      '  if (/^[^\\s#][^:]*:/.test(line)) { cur = line.split(":")[0].trim(); continue; }',
      '  const m = /^\\s+oauth_token:\\s*(.+)$/.exec(line);',
      '  if (m && cur) tokens[cur] = m[1].trim();',
      '}',
      'const lookupHost = reqHost === "gist.github.com" ? "github.com" : reqHost;',
      'const tok = tokens[lookupHost];',
      'if (!tok) process.exit(5);',
      'process.stdout.write(`protocol=https\\nhost=${reqHost}\\nusername=x-access-token\\npassword=${tok}\\n`);',
    ].join('\n')
    writeFileSync(fakeGhPath, fakeGhScript, { mode: 0o755 })
    chmodSync(fakeGhPath, 0o755)

    const { dataDir, db, service, executingTurns } = createHarness()
    service.dispose()
    const shimsDir = join(dataDir, 'identity-shims')
    mkdirSync(shimsDir, { recursive: true })
    const fakeShimGh = join(shimsDir, 'gh')
    writeFileSync(fakeShimGh, '#!/bin/sh\necho "SHIM_SHOULD_NOT_RUN" >&2\nexit 99\n', { mode: 0o755 })
    chmodSync(fakeShimGh, 0o755)

    const hostPath = stripShimsDirFromPath(
      process.env.PATH,
      process.env.WORKMATE_IDENTITY_SHIMS_DIR ?? '',
    )
    const scopedService = new MemberIdentityService({
      dataDir,
      endpointFile: join(dataDir, 'endpoint.json'),
      db,
      baseEnv: {
        ...process.env,
        PATH: `${shimsDir}${delimiter}${fakeBinDir}${delimiter}${hostPath}`,
      },
      resolveCliSessionIdentity: (raw) =>
        raw
          ? { provided: true, unresolved: false, canonicalSessionId: raw }
          : { provided: false, unresolved: false },
      getExecutingTurnContext: (sid) => executingTurns.get(sid),
    })

    const runGitCredFill = (
      env: NodeJS.ProcessEnv,
      host: string,
      cwd = repoDir,
    ): Promise<{ readonly status: number | null; readonly stdout: string; readonly stderr: string }> =>
      new Promise((resolvePromise, rejectPromise) => {
        const child = spawn('git', ['-C', cwd, 'credential', 'fill'], {
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
        })
        let stdout = ''
        let stderr = ''
        child.stdout.on('data', (chunk) => {
          stdout += String(chunk)
        })
        child.stderr.on('data', (chunk) => {
          stderr += String(chunk)
        })
        child.on('error', rejectPromise)
        child.on('close', (code) => resolvePromise({ status: code, stdout, stderr }))
        child.stdin.end(`protocol=https\nhost=${host}\n\n`)
      })

    try {
      scopedService.updateConfig({ enabled: true })
      const alice = scopedService.ensureMember({
        unionId: 'on_alice_gh',
        slug: 'alice-gh',
        displayName: 'Alice GH',
      })
      const bob = scopedService.ensureMember({
        unionId: 'on_bob_gh',
        slug: 'bob-gh',
        displayName: 'Bob GH',
      })

      const aliceGhDir = join(alice.sandboxDir, 'xdg-config', 'gh')
      mkdirSync(aliceGhDir, { recursive: true })
      writeFileSync(
        join(aliceGhDir, 'hosts.yml'),
        [
          'github.com:',
          '    user: alice-dev',
          '    oauth_token: demo_alice_github_cred_001',
          '    git_protocol: https',
          'ghe.example.com:',
          '    user: alice-corp',
          '    oauth_token: demo_alice_ghe_cred_002',
          '',
        ].join('\n'),
        { mode: 0o600 },
      )
      scopedService.markGrantAuthorized({
        unionIdOrSlug: 'on_alice_gh',
        toolName: 'gh',
        accountLabel: 'alice-dev',
      })

      // Bob has a stale hosts.yml on disk but is NOT authorized in member_tool_grants -> fail-closed
      const bobGhDir = join(bob.sandboxDir, 'xdg-config', 'gh')
      mkdirSync(bobGhDir, { recursive: true })
      writeFileSync(
        join(bobGhDir, 'hosts.yml'),
        'github.com:\n    user: bob-dev\n    oauth_token: demo_bob_unauth_cred\n',
        { mode: 0o600 },
      )

      executingTurns.set('sess-alice-gh', {
        botId: 'bot-alpha',
        larkAppId: 'cli_test_alpha',
        chatId: 'oc_team',
        chatType: 'group',
        senderOpenId: 'ou_alice_gh',
        senderUnionId: 'on_alice_gh',
        senderType: 'user',
        batchAllHuman: true,
        batchSenderOpenIds: ['ou_alice_gh'],
        batchSenderUnionIds: ['on_alice_gh'],
        routeKey: 'r-alice-gh',
        messageId: 'om_alice_gh',
        replyMode: 'reply',
        replyInThread: false,
      })
      executingTurns.set('sess-bob-gh', {
        botId: 'bot-alpha',
        larkAppId: 'cli_test_alpha',
        chatId: 'oc_team',
        chatType: 'group',
        senderOpenId: 'ou_bob_gh',
        senderUnionId: 'on_bob_gh',
        senderType: 'user',
        batchAllHuman: true,
        batchSenderOpenIds: ['ou_bob_gh'],
        batchSenderUnionIds: ['on_bob_gh'],
        routeKey: 'r-bob-gh',
        messageId: 'om_bob_gh',
        replyMode: 'reply',
        replyInThread: false,
      })

      const aliceGitRes = await scopedService.resolveForExecution({
        toolName: 'git',
        sessionId: 'sess-alice-gh',
      })
      expect(aliceGitRes.allowed).toBe(true)
      expect(aliceGitRes.envSet?.GH_CONFIG_DIR).toBe(aliceGhDir)
      expect(aliceGitRes.envSet?.GH_PROMPT_DISABLED).toBe('1')
      const aliceGitConfig = readFileSync(aliceGitRes.envSet!.GIT_CONFIG_GLOBAL!, 'utf8')
      expect(aliceGitConfig).toContain('[credential "https://github.com"]')
      expect(aliceGitConfig).toContain('[credential "https://gist.github.com"]')
      expect(aliceGitConfig).toContain('[credential "https://ghe.example.com"]')
      expect(aliceGitConfig).toContain(fakeGhPath)
      expect(aliceGitConfig).not.toContain(fakeShimGh)

      const makeExecEnv = (res: Awaited<ReturnType<MemberIdentityService['resolveForExecution']>>) => {
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          PATH: `${fakeBinDir}${delimiter}${hostPath}`,
          ...res.envSet,
        }
        for (const key of res.envUnset ?? []) {
          delete env[key]
        }
        return env
      }

      // Initialize real git repo to exercise git credential fill
      expect(
        (
          await spawnAsync('git', ['-C', repoDir, 'init', '-b', 'main'], {
            ...process.env,
            PATH: hostPath,
          })
        ).status,
      ).toBe(0)

      const aliceGitEnv = makeExecEnv(aliceGitRes)
      const ghFill = await runGitCredFill(aliceGitEnv, 'github.com')
      expect({ status: ghFill.status, stderr: ghFill.stderr, stdout: ghFill.stdout }).toEqual({
        status: 0,
        stderr: '',
        stdout: expect.stringContaining('password=demo_alice_github_cred_001'),
      })

      const gistFill = await runGitCredFill(aliceGitEnv, 'gist.github.com')
      expect(gistFill.status).toBe(0)
      expect(gistFill.stdout).toContain('password=demo_alice_github_cred_001')

      const gheFill = await runGitCredFill(aliceGitEnv, 'ghe.example.com')
      expect(gheFill.status).toBe(0)
      expect(gheFill.stdout).toContain('password=demo_alice_ghe_cred_002')

      // Non-GitHub host must NOT receive gh credentials
      const otherFill = await runGitCredFill(aliceGitEnv, 'code.other.example')
      expect(otherFill.status).not.toBe(0)
      expect(otherFill.stdout).not.toContain('demo_alice')

      // Unauthorized member (Bob) gets NO gh credential helper even if hosts.yml exists on disk
      const bobGitRes = await scopedService.resolveForExecution({
        toolName: 'git',
        sessionId: 'sess-bob-gh',
      })
      expect(bobGitRes.allowed).toBe(true)
      expect(bobGitRes.envSet?.GH_CONFIG_DIR).toBeUndefined()
      expect(bobGitRes.envUnset).toContain('GH_CONFIG_DIR')
      const bobGitConfig = readFileSync(bobGitRes.envSet!.GIT_CONFIG_GLOBAL!, 'utf8')
      expect(bobGitConfig).not.toContain('[credential "https://github.com"]')
      const bobFill = await runGitCredFill(makeExecEnv(bobGitRes), 'github.com')
      expect(bobFill.status).not.toBe(0)
      expect(bobFill.stdout).not.toContain('demo_')

      // Explicit per-member git rule credentialHelperCommand overrides auto-bound gh helper
      scopedService.upsertMemberGitRule('on_alice_gh', {
        id: 'override-repo',
        matchType: 'gitdir',
        pattern: repoDir,
        credentialHelperCommand:
          '!printf "username=override-user\\npassword=demo_override_rule_cred\\n"',
      })
      const aliceOverrideRes = await scopedService.resolveForExecution({
        toolName: 'git',
        sessionId: 'sess-alice-gh',
      })
      const overrideFill = await runGitCredFill(makeExecEnv(aliceOverrideRes), 'github.com')
      expect(overrideFill.status).toBe(0)
      expect(overrideFill.stdout).toContain('password=demo_override_rule_cred')

      // Resetting `gh` immediately removes GitHub credential helper from sandbox gitconfig
      scopedService.removeMemberGitRule('on_alice_gh', 'override-repo')
      scopedService.resetMember('on_alice_gh', 'gh')
      const resetGitConfig = readFileSync(aliceGitRes.envSet!.GIT_CONFIG_GLOBAL!, 'utf8')
      expect(resetGitConfig).not.toContain('[credential "https://github.com"]')
      const afterResetRes = await scopedService.resolveForExecution({
        toolName: 'git',
        sessionId: 'sess-alice-gh',
      })
      const afterResetFill = await runGitCredFill(makeExecEnv(afterResetRes), 'github.com')
      expect(afterResetFill.status).not.toBe(0)
    } finally {
      scopedService.dispose()
      db.close()
    }
  })

  it('enforces execution gate error codes (tool_not_configured, disabled tool passthrough, session_identity_mismatch, unresolved session, missing_sender_identity)', async () => {
    const { db, service, executingTurns, externalToCanonical } = createHarness()
    try {
      service.updateConfig({ enabled: true })
      service.upsertTool({
        name: 'disabled-cli',
        enabled: false,
        mode: 'isolated-home',
        requireAuth: true,
      })

      // 1) Unconfigured tool -> tool_not_configured + denied audit
      const unknownTool = await service.resolveForExecution({
        toolName: 'unlisted-cli',
        sessionId: 'sess-1',
      })
      expect(unknownTool.allowed).toBe(false)
      expect(unknownTool.code).toBe('tool_not_configured')

      // 2) Configured but disabled tool -> passthrough
      const disabledTool = await service.resolveForExecution({
        toolName: 'disabled-cli',
        sessionId: 'sess-1',
      })
      expect(disabledTool).toEqual({
        allowed: true,
        passthrough: true,
        toolName: 'disabled-cli',
      })

      // 3) Conflicting sessionId vs externalSessionId -> session_identity_mismatch
      externalToCanonical.set('ext-conflict', 'sess-other')
      const mismatch = await service.resolveForExecution({
        toolName: 'lark-cli',
        sessionId: 'sess-primary',
        externalSessionId: 'ext-conflict',
      })
      expect(mismatch.allowed).toBe(false)
      expect(mismatch.code).toBe('session_identity_mismatch')

      // 4) Unresolved external session -> missing_session_context
      const unresolved = await service.resolveForExecution({
        toolName: 'lark-cli',
        sessionId: 'ext:unknown-ext',
      })
      expect(unresolved.allowed).toBe(false)
      expect(unresolved.code).toBe('missing_session_context')

      // 5) Active human turn with neither unionId nor openId -> missing_sender_identity
      executingTurns.set('sess-anon-human', {
        botId: 'bot-alpha',
        larkAppId: 'cli_test_alpha',
        chatId: 'oc_team',
        chatType: 'group',
        senderOpenId: '',
        senderType: 'user',
        batchAllHuman: true,
        routeKey: 'r-anon',
        messageId: 'om_anon',
        replyMode: 'reply',
        replyInThread: false,
      })
      const missingSender = await service.resolveForExecution({
        toolName: 'lark-cli',
        sessionId: 'sess-anon-human',
      })
      expect(missingSender.allowed).toBe(false)
      expect(missingSender.code).toBe('missing_sender_identity')

      const audits = service.listAuditEvents({ limit: 20 })
      expect(audits.some((e) => e.outcome === 'denied' && e.reason === 'tool_not_configured')).toBe(
        true,
      )
      expect(
        audits.some((e) => e.outcome === 'denied' && e.reason === 'session_identity_mismatch'),
      ).toBe(true)
      expect(
        audits.some((e) => e.outcome === 'denied' && e.reason === 'missing_sender_identity'),
      ).toBe(true)
    } finally {
      service.dispose()
      db.close()
    }
  })

  it('enforces member_disabled, token_exchange_failed, and global serviceIdentityUnionId resolution contracts', async () => {
    const mockRunner: SandboxCommandRunner = async (cmd, args) => {
      if (cmd === 'corp-cli' && args.includes('fail-jwt')) {
        return { exitCode: 1, stdout: '', stderr: 'upstream exchange 503' }
      }
      return { exitCode: 0, stdout: '{}', stderr: '' }
    }

    const { db, service, executingTurns } = createHarness({ commandRunner: mockRunner })
    try {
      service.updateConfig({ enabled: true })
      service.upsertTool({
        name: 'corp-cli',
        enabled: true,
        mode: 'profile-env',
        profileEnvKey: 'CORP_PROFILE',
        requireAuth: true,
      })
      service.upsertTool({
        name: 'repo-fail-cli',
        enabled: true,
        mode: 'token-exchange',
        exchangeSourceTool: 'corp-cli',
        targetEnvKey: 'REPO_JWT',
        exchangeArgs: ['fail-jwt'],
        requireAuth: true,
      })

      // 1) Disabled member -> member_disabled
      service.ensureMember({
        unionId: 'on_disabled',
        slug: 'disabled-user',
        displayName: 'Disabled User',
        status: 'disabled',
      })
      service.markGrantAuthorized({ unionIdOrSlug: 'on_disabled', toolName: 'corp-cli' })
      executingTurns.set('sess-disabled', {
        botId: 'bot-alpha',
        larkAppId: 'cli_test_alpha',
        chatId: 'oc_team',
        chatType: 'group',
        senderOpenId: 'ou_disabled',
        senderUnionId: 'on_disabled',
        senderType: 'user',
        batchAllHuman: true,
        routeKey: 'r-disabled',
        messageId: 'om_disabled',
        replyMode: 'reply',
        replyInThread: false,
      })
      const disabledMemberRes = await service.resolveForExecution({
        toolName: 'corp-cli',
        sessionId: 'sess-disabled',
      })
      expect(disabledMemberRes.allowed).toBe(false)
      expect(disabledMemberRes.code).toBe('member_disabled')

      // 2) Active member with authorized source tool but failing token-exchange -> token_exchange_failed
      service.ensureMember({ unionId: 'on_alice', slug: 'alice', displayName: 'Alex Chen' })
      service.markGrantAuthorized({ unionIdOrSlug: 'on_alice', toolName: 'corp-cli' })
      executingTurns.set('sess-exchange-err', {
        botId: 'bot-alpha',
        larkAppId: 'cli_test_alpha',
        chatId: 'oc_team',
        chatType: 'group',
        senderOpenId: 'ou_alice',
        senderUnionId: 'on_alice',
        senderType: 'user',
        batchAllHuman: true,
        routeKey: 'r-exchange',
        messageId: 'om_exchange',
        replyMode: 'reply',
        replyInThread: false,
      })
      const exchangeErrRes = await service.resolveForExecution({
        toolName: 'repo-fail-cli',
        sessionId: 'sess-exchange-err',
      })
      expect(exchangeErrRes.allowed).toBe(false)
      expect(exchangeErrRes.code).toBe('token_exchange_failed')
      expect(exchangeErrRes.source).toBe('human_turn')
      expect(exchangeErrRes.member?.unionId).toBe('on_alice')

      // 3) allowNonHumanServiceIdentity=true without override or global serviceIdentityUnionId -> denied
      service.updateConfig({ allowNonHumanServiceIdentity: true })
      const unconfiguredSvc = await service.resolveForExecution({
        toolName: 'corp-cli',
        sessionId: 'sess-bg-none',
      })
      expect(unconfiguredSvc.allowed).toBe(false)
      expect(unconfiguredSvc.code).toBe('non_human_turn_denied')

      // 4) Global serviceIdentityUnionId -> resolves through member sandbox with source=service_identity
      service.ensureMember({ unionId: 'on_svc', slug: 'svc-bot', displayName: 'Service Bot' })
      service.markGrantAuthorized({ unionIdOrSlug: 'on_svc', toolName: 'corp-cli' })
      service.updateConfig({ serviceIdentityUnionId: 'svc-bot' })
      const globalSvcRes = await service.resolveForExecution({
        toolName: 'corp-cli',
        sessionId: 'sess-bg-global',
      })
      expect(globalSvcRes.allowed).toBe(true)
      expect(globalSvcRes.source).toBe('service_identity')
      expect(globalSvcRes.member?.unionId).toBe('on_svc')
      expect(globalSvcRes.envSet?.CORP_PROFILE).toBe('svc-bot')

      const audits = service.listAuditEvents({ limit: 30 })
      expect(audits.some((e) => e.outcome === 'denied' && e.reason === 'member_disabled')).toBe(true)
      expect(
        audits.some((e) => e.outcome === 'error' && e.toolName === 'repo-fail-cli'),
      ).toBe(true)
      expect(
        audits.some(
          (e) =>
            e.outcome === 'allowed' && e.reason === 'service_identity' && e.unionId === 'on_svc',
        ),
      ).toBe(true)
    } finally {
      service.dispose()
      db.close()
    }
  })

  it('inspectSessionIdentity resolves human turns, handles conflicts/unresolved sessions safely, and falls back to service identity', async () => {
    const { db, service, executingTurns, externalToCanonical } = createHarness()
    try {
      service.updateConfig({ enabled: true })
      service.ensureMember({ unionId: 'on_alice', slug: 'alice', displayName: 'Alex Chen' })
      service.ensureMember({ unionId: 'on_svc', slug: 'svc-bot', displayName: 'Service Bot' })

      // 1) Session conflict does not throw; reports resolved=false
      externalToCanonical.set('ext-b', 'sess-b')
      const conflict = await service.inspectSessionIdentity({
        sessionId: 'sess-a',
        externalSessionId: 'ext-b',
      })
      expect(conflict.enabled).toBe(true)
      expect(conflict.resolved).toBe(false)
      expect(conflict.tools.length).toBeGreaterThan(0)

      // 2) Missing / unresolved session -> resolved=false
      const missing = await service.inspectSessionIdentity({})
      expect(missing.resolved).toBe(false)
      const unresolved = await service.inspectSessionIdentity({ sessionId: 'ext:missing' })
      expect(unresolved.resolved).toBe(false)

      // 3) Active human turn -> resolved=true with human_turn & member view
      executingTurns.set('sess-human', {
        botId: 'bot-alpha',
        larkAppId: 'cli_test_alpha',
        chatId: 'oc_team',
        chatType: 'group',
        senderOpenId: 'ou_alice',
        senderUnionId: 'on_alice',
        senderName: 'Alex Chen',
        senderType: 'user',
        batchAllHuman: true,
        routeKey: 'r-human',
        messageId: 'om_human',
        replyMode: 'reply',
        replyInThread: false,
      })
      const humanMe = await service.inspectSessionIdentity({ sessionId: 'sess-human' })
      expect(humanMe.resolved).toBe(true)
      expect(humanMe.source).toBe('human_turn')
      expect(humanMe.unionId).toBe('on_alice')
      expect(humanMe.member?.slug).toBe('alice')

      // 4) Ambiguous batch without service identity -> resolved=false
      executingTurns.set('sess-ambig', {
        botId: 'bot-alpha',
        larkAppId: 'cli_test_alpha',
        chatId: 'oc_team',
        chatType: 'group',
        senderOpenId: 'ou_alice',
        senderUnionId: 'on_alice',
        senderType: 'user',
        batchAllHuman: true,
        batchSenderUnionIds: ['on_alice', 'on_bob'],
        routeKey: 'r-ambig',
        messageId: 'om_ambig',
        replyMode: 'reply',
        replyInThread: false,
      })
      const ambigNoSvc = await service.inspectSessionIdentity({ sessionId: 'sess-ambig' })
      expect(ambigNoSvc.resolved).toBe(false)

      // 5) Configured service identity acts as fallback for non-human & unknown sessions
      service.updateConfig({
        allowNonHumanServiceIdentity: true,
        serviceIdentityUnionId: 'svc-bot',
      })
      const bgSvcMe = await service.inspectSessionIdentity({ sessionId: 'sess-bg' })
      expect(bgSvcMe.resolved).toBe(true)
      expect(bgSvcMe.source).toBe('service_identity')
      expect(bgSvcMe.unionId).toBe('on_svc')
      expect(bgSvcMe.member?.slug).toBe('svc-bot')

      const ambigWithSvc = await service.inspectSessionIdentity({ sessionId: 'sess-ambig' })
      expect(ambigWithSvc.resolved).toBe(true)
      expect(ambigWithSvc.source).toBe('service_identity')
      expect(ambigWithSvc.unionId).toBe('on_svc')
    } finally {
      service.dispose()
      db.close()
    }
  })
})
