import { z } from 'zod'

export const IDENTITY_TOOL_MODES = [
  'isolated-home',
  'profile-env',
  'token-exchange',
  'lark-cli',
  'git',
  'gh',
  'plugin',
] as const

export type IdentityToolMode = (typeof IDENTITY_TOOL_MODES)[number]

export const IDENTITY_AUTH_POLL_MODES = ['poll', 'blocking'] as const
export type IdentityAuthPollMode = (typeof IDENTITY_AUTH_POLL_MODES)[number]

export const MEMBER_IDENTITY_STATUSES = ['active', 'disabled'] as const
export type MemberIdentityStatus = (typeof MEMBER_IDENTITY_STATUSES)[number]

export const MEMBER_TOOL_GRANT_STATUSES = [
  'authorized',
  'pending',
  'expired',
  'revoked',
] as const
export type MemberToolGrantStatus = (typeof MEMBER_TOOL_GRANT_STATUSES)[number]

export const IDENTITY_AUDIT_ACTIONS = [
  'resolve',
  'grant',
  'auth_begin',
  'auth_complete',
  'auth_verify',
  'revoke',
  'reset',
] as const
export type IdentityAuditAction = (typeof IDENTITY_AUDIT_ACTIONS)[number]

export const IDENTITY_AUDIT_OUTCOMES = [
  'allowed',
  'passthrough',
  'denied',
  'auth_required',
  'error',
] as const
export type IdentityAuditOutcome = (typeof IDENTITY_AUDIT_OUTCOMES)[number]

/**
 * Reserved system/shell/runtime commands that must never be shadowed by
 * identity shims to prevent infinite recursion or host shell breakage.
 */
export const RESERVED_IDENTITY_TOOL_NAMES = new Set<string>([
  'workmate',
  'sh',
  'bash',
  'zsh',
  'fish',
  'dash',
  'csh',
  'tcsh',
  'ksh',
  'node',
  'npm',
  'pnpm',
  'npx',
  'yarn',
  'bun',
  'deno',
  'python',
  'python3',
  'env',
  'sudo',
  'su',
  'exec',
  'login',
  'passwd',
  'open',
  'kill',
  'rm',
  'cp',
  'mv',
  'ls',
  'cat',
  'chmod',
  'chown',
  'mkdir',
  'find',
  'which',
  'xargs',
])

export const TOOL_NAME_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/
export const MEMBER_SLUG_REGEX = /^[a-z0-9][a-z0-9._-]{0,47}$/
export const ENV_KEY_REGEX = /^[A-Z_][A-Z0-9_]*$/

export function validateToolName(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed || !TOOL_NAME_REGEX.test(trimmed) || trimmed === '.' || trimmed === '..') {
    throw new Error(
      `Invalid identity tool name "${raw}": must match ${TOOL_NAME_REGEX.source}`,
    )
  }
  if (RESERVED_IDENTITY_TOOL_NAMES.has(trimmed.toLowerCase())) {
    throw new Error(`Tool name "${trimmed}" is reserved and cannot be shimmed`)
  }
  return trimmed
}

export function validateMemberSlug(raw: string): string {
  const trimmed = raw.trim().toLowerCase()
  if (!trimmed || !MEMBER_SLUG_REGEX.test(trimmed) || trimmed === '.' || trimmed === '..') {
    throw new Error(
      `Invalid member slug "${raw}": must match ${MEMBER_SLUG_REGEX.source}`,
    )
  }
  return trimmed
}

const EnvKeySchema = z
  .string()
  .trim()
  .regex(ENV_KEY_REGEX, 'Environment variable key must be uppercase ASCII identifier')

const EnvRecordSchema = z.record(EnvKeySchema, z.string())

export const IdentityToolConfigSchema = z
  .object({
    name: z
      .string()
      .trim()
      .refine((v) => {
        try {
          validateToolName(v)
          return true
        } catch {
          return false
        }
      }, 'Invalid or reserved identity tool name'),
    enabled: z.boolean().default(true),
    mode: z.enum(IDENTITY_TOOL_MODES),
    description: z.string().trim().max(240).optional(),
    /**
     * When true, execution fails closed with `auth_required` unless the member
     * holds an `authorized` grant (or a live check succeeds). Defaults to `false`
     * for `git` and `true` for credential-backed tools.
     */
    requireAuth: z.boolean().optional(),
    /**
     * Isolate `HOME` and `XDG_*` directories into the member's sandbox root.
     * Defaults to `true` for `isolated-home` and `lark-cli`.
     */
    isolateHome: z.boolean().optional(),
    /** Env var name receiving the member profile slug (for `profile-env` mode). */
    profileEnvKey: EnvKeySchema.optional(),
    /** Optional prefix prepended to member slug when setting `profileEnvKey`. */
    profilePrefix: z.string().max(32).optional(),
    /** Env var name receiving the exchanged token (for `token-exchange` mode). */
    targetEnvKey: EnvKeySchema.optional(),
    /**
     * Another configured tool whose resolved sandbox env should be reused when
     * invoking `exchangeCommand` (e.g. a profile-based CLI providing JWT exchange).
     */
    exchangeSourceTool: z.string().trim().min(1).max(64).optional(),
    /** Binary executed to mint a short-lived token (defaults to `exchangeSourceTool`). */
    exchangeCommand: z.string().trim().min(1).max(256).optional(),
    /** Arguments passed to `exchangeCommand`. */
    exchangeArgs: z.array(z.string()).max(32).optional(),
    /** Optional dot-separated JSON path extracted from stdout of `exchangeCommand`. */
    exchangeJsonPath: z.string().trim().min(1).max(128).optional(),
    /** In-memory cache TTL in seconds for exchanged tokens (30..86400, default 600). */
    exchangeCacheTtlSec: z.number().int().min(30).max(86_400).optional(),
    /**
     * Extra static env vars injected for this tool. Supports placeholders:
     * `${SANDBOX_DIR}`, `${SANDBOX_HOME}`, `${SANDBOX_CONFIG}`, `${SANDBOX_DATA}`,
     * `${SANDBOX_CACHE}`, `${MEMBER_SLUG}`, `${MEMBER_UNION_ID}`, `${MEMBER_NAME}`.
     */
    extraEnv: EnvRecordSchema.optional(),
    /** Host env vars explicitly unset before spawning the real tool binary. */
    stripEnvKeys: z.array(EnvKeySchema).max(64).optional(),
    /** Optional arguments prepended before caller arguments. */
    prependArgs: z.array(z.string()).max(16).optional(),
    /** Declarative remote non-blocking auth start command args. */
    authBeginArgs: z.array(z.string()).max(32).optional(),
    /** Declarative remote auth completion command args (supports `${TOKEN}` / `${DEVICE_CODE}`). */
    authCompleteArgs: z.array(z.string()).max(32).optional(),
    /** Declarative auth verification command args (exit 0 confirms authorized). */
    authStatusArgs: z.array(z.string()).max(32).optional(),
    /** Optional git credential helper command line written into sandbox gitconfig. */
    credentialHelperCommand: z.string().trim().max(512).optional(),
    /**
     * Plugin executable name (relative to `<workmateHome>/identity-plugins/`) or
     * absolute path strictly inside that trusted directory (for `plugin` mode).
     */
    plugin: z.string().trim().min(1).max(256).optional(),
    /** Optional fixed arguments prepended before `<action>` when invoking a plugin executable. */
    pluginArgs: z.array(z.string()).max(16).optional(),
    /** Optional per-invocation timeout in milliseconds for plugin mode (1000..120000). */
    pluginTimeoutMs: z.number().int().min(1_000).max(120_000).optional(),
    /** Optional non-secret JSON config object forwarded to a plugin on every action. */
    pluginConfig: z.record(z.string(), z.unknown()).optional(),
    /**
     * Upstream tool names this tool depends on (for linked grant checks,
     * post-auth verification fan-out, reset invalidation, and `depEnvs` injection).
     */
    dependsOn: z.array(z.string().trim().min(1).max(64)).max(8).optional(),
    /**
     * Explicit env overrides used when `allowNonHumanServiceIdentity` is enabled
     * and a non-human trigger (schedule/reminder) invokes this tool.
     */
    serviceIdentityOverride: EnvRecordSchema.optional(),
  })
  .superRefine((tool, ctx) => {
    if (tool.mode === 'profile-env' && !tool.profileEnvKey) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['profileEnvKey'],
        message: 'profileEnvKey is required when mode is "profile-env"',
      })
    }
    if (tool.mode === 'token-exchange') {
      if (!tool.targetEnvKey) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['targetEnvKey'],
          message: 'targetEnvKey is required when mode is "token-exchange"',
        })
      }
      if (!tool.exchangeCommand && !tool.exchangeSourceTool) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['exchangeCommand'],
          message: 'exchangeCommand or exchangeSourceTool is required when mode is "token-exchange"',
        })
      }
      if (!tool.exchangeArgs || tool.exchangeArgs.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['exchangeArgs'],
          message: 'exchangeArgs must be a non-empty array when mode is "token-exchange"',
        })
      }
    }
    if (tool.mode === 'plugin') {
      if (!tool.plugin) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['plugin'],
          message: 'plugin executable path or filename is required when mode is "plugin"',
        })
      } else if (/[\r\n\0]/.test(tool.plugin)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['plugin'],
          message: 'plugin cannot contain control characters',
        })
      }
    }
    if (tool.dependsOn && tool.dependsOn.includes(tool.name)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['dependsOn'],
        message: 'dependsOn cannot reference the tool itself',
      })
    }
  })

export type IdentityToolConfig = z.infer<typeof IdentityToolConfigSchema>

export const BUILTIN_IDENTITY_TOOLS: readonly IdentityToolConfig[] = [
  {
    name: 'lark-cli',
    enabled: true,
    mode: 'lark-cli',
    description: 'Lark/Feishu CLI with per-member isolated HOME and Device Flow OAuth',
    requireAuth: true,
    isolateHome: true,
    stripEnvKeys: [
      'FEISHU_APP_ID',
      'FEISHU_APP_SECRET',
      'LARK_CHANNEL',
      'OPENCLAW_HOME',
      'HERMES_HOME',
    ],
  },
  {
    name: 'git',
    enabled: true,
    mode: 'git',
    description: 'Git author/committer identity and sandboxed global config',
    requireAuth: false,
    isolateHome: false,
  },
  {
    name: 'gh',
    enabled: true,
    mode: 'gh',
    description: 'GitHub CLI with per-member GH_CONFIG_DIR isolation',
    requireAuth: true,
    isolateHome: false,
    stripEnvKeys: ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN'],
  },
]

export const IdentitySandboxConfigSchema = z.object({
  enabled: z.boolean().default(false),
  defaultPolicy: z.literal('fail_closed').default('fail_closed'),
  allowNonHumanServiceIdentity: z.boolean().default(false),
  serviceIdentityUnionId: z.string().trim().min(1).max(128).optional(),
  splitBatchBySender: z.boolean().default(true),
  tools: z.array(IdentityToolConfigSchema).default(() => [...BUILTIN_IDENTITY_TOOLS]),
})

export type IdentitySandboxConfig = z.infer<typeof IdentitySandboxConfigSchema>

export const DEFAULT_IDENTITY_SANDBOX_CONFIG: IdentitySandboxConfig =
  IdentitySandboxConfigSchema.parse({})

export const MEMBER_GIT_RULE_MATCH_TYPES = ['gitdir', 'remote'] as const
export type MemberGitRuleMatchType = (typeof MEMBER_GIT_RULE_MATCH_TYPES)[number]

export const GIT_RULE_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/

export const MemberGitRuleSchema = z
  .object({
    /** Unique rule identifier within this member's sandbox (e.g. "workmate", "github"). */
    id: z
      .string()
      .trim()
      .regex(GIT_RULE_ID_REGEX, 'Git rule id must be alphanumeric/._- (1..64 chars)'),
    /** Match by repository directory prefix (`gitdir`) or remote URL glob (`remote`). */
    matchType: z.enum(MEMBER_GIT_RULE_MATCH_TYPES),
    /** Directory path (`gitdir`) or remote URL pattern (`remote`, e.g. `https://github.com/**`). */
    pattern: z.string().trim().min(1).max(512),
    gitName: z.string().trim().min(1).max(128).optional(),
    gitEmail: z.string().trim().min(1).max(256).optional(),
    credentialHelperCommand: z.string().trim().min(1).max(512).optional(),
  })
  .superRefine((rule, ctx) => {
    if (!rule.gitName && !rule.gitEmail && !rule.credentialHelperCommand) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'At least one override field (gitName, gitEmail, or credentialHelperCommand) is required',
      })
    }
    if (/[\r\n]/.test(rule.pattern)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['pattern'],
        message: 'pattern cannot contain newline characters',
      })
    }
  })

export type MemberGitRule = z.infer<typeof MemberGitRuleSchema>
export const MemberGitRulesArraySchema = z.array(MemberGitRuleSchema).max(32)

export interface MemberIdentityRecord {
  readonly unionId: string
  readonly slug: string
  readonly displayName: string
  readonly gitName?: string
  readonly gitEmail?: string
  readonly gitRules?: readonly MemberGitRule[]
  readonly status: MemberIdentityStatus
  readonly createdAtMs: number
  readonly updatedAtMs: number
}

export interface MemberToolAuthMeta {
  readonly accountLabel?: string
  readonly verificationUrl?: string
  readonly userCode?: string
  readonly deviceCode?: string
  readonly completeToken?: string
  readonly stateToken?: string
  readonly pollMode?: IdentityAuthPollMode
  readonly pollIntervalMs?: number
  readonly expiresAtMs?: number
  readonly qrAscii?: string
  readonly lastMessage?: string
}

export interface MemberToolGrantRecord {
  readonly unionId: string
  readonly toolName: string
  readonly status: MemberToolGrantStatus
  readonly authMeta?: MemberToolAuthMeta
  readonly verifiedAtMs?: number
  readonly updatedAtMs: number
}

export interface MemberIdentityView extends MemberIdentityRecord {
  readonly sandboxDir: string
  readonly grants: readonly MemberToolGrantRecord[]
}

export interface IdentityAuditEventRecord {
  readonly seq: number
  readonly id: string
  readonly unionId?: string
  readonly memberSlug?: string
  readonly toolName: string
  readonly action: IdentityAuditAction
  readonly outcome: IdentityAuditOutcome
  readonly reason?: string
  readonly sessionId?: string
  readonly botId?: string
  readonly chatId?: string
  readonly createdAtMs: number
}

export type IdentityResolutionErrorCode =
  | 'session_identity_mismatch'
  | 'missing_session_context'
  | 'non_human_turn_denied'
  | 'ambiguous_batch_sender'
  | 'missing_sender_identity'
  | 'member_disabled'
  | 'auth_required'
  | 'token_exchange_failed'
  | 'plugin_failed'
  | 'tool_not_configured'

export type IdentityResolutionSource =
  | 'human_turn'
  | 'question_reply'
  | 'peer_delegated'
  | 'scheduled_peer_delegated'
  | 'bot_listener_admin'
  | 'schedule_run_as'
  | 'schedule_creator'
  | 'schedule_bot_admin'
  | 'reminder_creator'
  | 'reminder_bot_admin'
  | 'dreaming_bot_admin'
  | 'service_identity'
  | 'git_local_readonly'
  | 'plugin_anonymous'

export interface AutomationSessionIdentityContext {
  readonly kind: 'schedule' | 'reminder' | 'dreaming'
  readonly scheduleId?: string
  readonly botId?: string
  readonly chatId?: string
  readonly runAsUnionId?: string
  readonly creatorUnionId?: string
  readonly creatorOpenId?: string
  readonly creatorName?: string
  readonly delegateCreatorIdentity?: boolean
  readonly label?: string
}

export interface IdentityResolveResult {
  readonly allowed: boolean
  readonly passthrough?: boolean
  readonly source?: IdentityResolutionSource
  readonly code?: IdentityResolutionErrorCode
  readonly message?: string
  readonly toolName: string
  readonly member?: {
    readonly unionId: string
    readonly slug: string
    readonly displayName: string
  }
  readonly envSet?: Readonly<Record<string, string>>
  readonly envUnset?: readonly string[]
  readonly prependArgs?: readonly string[]
  readonly authHint?: string
}

export interface ToolAuthBeginResult {
  readonly ok: boolean
  readonly unionId: string
  readonly memberSlug: string
  readonly toolName: string
  readonly status: MemberToolGrantStatus
  readonly manual?: boolean
  readonly sourceTool?: string
  readonly verificationUrl?: string
  readonly userCode?: string
  readonly deviceCode?: string
  readonly completeToken?: string
  readonly stateToken?: string
  readonly pollMode?: IdentityAuthPollMode
  readonly pollIntervalMs?: number
  readonly expiresAtMs?: number
  readonly message: string
  readonly rawOutput?: string
}

export interface ToolAuthVerifyResult {
  readonly ok: boolean
  readonly authorized: boolean
  readonly unionId: string
  readonly memberSlug: string
  readonly toolName: string
  readonly status: MemberToolGrantStatus
  readonly accountLabel?: string
  readonly message: string
}

export type BatchToolAuthBeginItemKind =
  | 'started'
  | 'already_authorized'
  | 'linked'
  | 'manual'
  | 'failed'

export interface BatchToolAuthBeginItem {
  readonly kind: BatchToolAuthBeginItemKind
  readonly toolName: string
  readonly mode: IdentityToolMode
  readonly sourceTool?: string
  readonly verificationUrl?: string
  readonly userCode?: string
  readonly deviceCode?: string
  readonly completeToken?: string
  readonly expiresAtMs?: number
  readonly accountLabel?: string
  readonly message: string
}

export interface BatchToolAuthBeginResult {
  readonly ok: boolean
  readonly unionId: string
  readonly memberSlug: string
  readonly items: readonly BatchToolAuthBeginItem[]
  readonly startedCount: number
  readonly alreadyAuthorizedCount: number
  readonly linkedCount: number
  readonly manualCount: number
  readonly failedCount: number
}

export interface BatchToolAuthVerifyResult {
  readonly ok: boolean
  readonly unionId: string
  readonly memberSlug: string
  readonly items: readonly ToolAuthVerifyResult[]
  readonly authorizedCount: number
  readonly pendingCount: number
  readonly failedCount: number
}

export interface SandboxPaths {
  readonly rootDir: string
  readonly homeDir: string
  readonly xdgConfigDir: string
  readonly xdgDataDir: string
  readonly xdgCacheDir: string
  readonly gitDir: string
  readonly gitConfigPath: string
  readonly sshDir: string
  readonly browserDir: string
}
