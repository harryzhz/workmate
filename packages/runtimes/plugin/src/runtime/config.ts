import { createHmac } from 'node:crypto'
import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join, resolve } from 'node:path'
import { stripSshSessionEnv } from '@workmate/runtime-acp'
import type { CatalogModelEntry } from '../catalog-adapter.js'
import type {
  ExternalRuntimeAuthMethod,
  ExternalRuntimeConfig,
  ExternalRuntimeOverride,
  ExternalRuntimeProfileCapabilities,
} from '../types.js'
import type { RuntimeSwarmCapability } from './swarm-mode.js'

export interface RuntimeTierTargetRecommendation {
  readonly weight: number
  readonly model: string
  readonly reasoningEffort: string
}

export interface RuntimeNewBotPreference {
  readonly priority: number
  readonly defaultModel?: string
  readonly reasoningEffort?: string
}

export interface RuntimeProfileCapabilitiesSpec
  extends Omit<ExternalRuntimeProfileCapabilities, 'authMethods'> {
  readonly defaultAuthMethods?: readonly ExternalRuntimeAuthMethod[]
}

export function expandRuntimeCwd(rawCwd?: string): string {
  const trimmed = rawCwd?.trim() ?? ''
  if (!trimmed) return process.cwd()
  if (trimmed === '~') return homedir()
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return join(homedir(), trimmed.slice(2))
  }
  return resolve(trimmed)
}

/** Resolved runtime configuration plus code-only catalog defaults. */
export interface ExternalRuntimeSpec extends ExternalRuntimeConfig {
  readonly fallbackModels: readonly CatalogModelEntry[]
  /** Static effort hints keyed by full, lowercase model ID. Never a model inventory. */
  readonly fallbackEffortsByModel?: Readonly<Record<string, readonly string[]>>
  /** Context window assumed for probed models that have no fallback entry. */
  readonly defaultContextWindow?: number
  /** Ordered executable aliases probed across PATH when the user did not override `command`. */
  readonly commandCandidates?: readonly string[]
  /** CLI binary names recognized by command-line profile import (`codex`, `agy`, `traecli`, ...). */
  readonly cliCommandAliases?: readonly string[]
  /** Ambient process env keys holding this runtime's external conversation/thread ID. */
  readonly ambientSessionEnvKeys?: readonly string[]
  /** Automatic `authMethodId` inferred when specific env keys are present in command import. */
  readonly autoAuthMethodByEnv?: Readonly<Record<string, string>>
  /** Priority & defaults when initializing a newly created bot. */
  readonly preferredForNewBot?: RuntimeNewBotPreference
  /** Recommended 3-tier difficulty routing weights & models when building multi-agent presets. */
  readonly recommendedTierRouting?: Readonly<
    Record<'lite' | 'standard' | 'heavy', RuntimeTierTargetRecommendation>
  >
  /** Declarative launch profile UI/resolver capabilities. */
  readonly profileCapabilitiesSpec?: RuntimeProfileCapabilitiesSpec
  /**
   * Declarative global skills root locations for runtimes that do not discover
   * skills from the standard `~/.agents/skills` path (e.g. Claude Code).
   */
  readonly skillLocations?: readonly RuntimeSkillLocation[]
  /**
   * Share a single multiplexed ACP child process per `(instance, runtime, profile)`
   * with isolated data directory storage (used for Antigravity `agy acp`).
   */
  readonly poolProcesses?: boolean
  /** Declarative Swarm / Agent Team activation capability metadata. */
  readonly swarmCapability?: RuntimeSwarmCapability
}

export interface RuntimeSkillLocation {
  /** Default skills root directory when no env override is active (supports `~`), e.g. `~/.claude/skills`. */
  readonly defaultDir: string
  /** Optional env var holding this runtime's config/home root (e.g. `CLAUDE_CONFIG_DIR`). */
  readonly envHomeKey?: string
  /** Subdirectory under `envHomeKey` (defaults to `'skills'`). */
  readonly envSubdir?: string
}

export function isCodexGptModel(runtimeId: string, modelId: string): boolean {
  return runtimeId === 'codex' && /^gpt-/i.test(modelId)
}

const CODEX_THROUGH_MAX = ['low', 'medium', 'high', 'xhigh', 'max'] as const
const CODEX_THROUGH_ULTRA = [...CODEX_THROUGH_MAX, 'ultra'] as const

// Effort metadata only. A known ID does not make the model available offline.
const CODEX_GPT_EFFORTS = new Map<string, readonly string[]>([
  ['gpt-6.3-astra', CODEX_THROUGH_ULTRA],
  ['gpt-6.2-astra', CODEX_THROUGH_ULTRA],
  ['gpt-6.2-sol', CODEX_THROUGH_ULTRA],
  ['gpt-6.1-terra', CODEX_THROUGH_ULTRA],
  ['gpt-6.1-sol', CODEX_THROUGH_ULTRA],
  ['gpt-6-astra', CODEX_THROUGH_ULTRA],
  ['gpt-6-sol', CODEX_THROUGH_ULTRA],
  ['gpt-6-luna', CODEX_THROUGH_MAX],
  ['gpt-5.6-luna', CODEX_THROUGH_MAX],
])

export function codexGptFallbackEfforts(modelId: string): readonly string[] | undefined {
  return CODEX_GPT_EFFORTS.get(modelId.toLowerCase())
}

const CODEX_FALLBACK_MODELS: readonly CatalogModelEntry[] = [
  { id: 'gpt-6.1-sol', name: 'GPT-6.1-Sol', contextWindow: 400_000, defaultEffort: 'xhigh' },
  { id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol', contextWindow: 400_000, defaultEffort: 'high' },
].map((model) => ({ ...model, reasoningEfforts: codexGptFallbackEfforts(model.id) }))

const AGY_FALLBACK_MODELS: readonly CatalogModelEntry[] = [
  {
    id: 'gemini-4-neon',
    name: 'Gemini 4 Neon',
    contextWindow: 1_048_576,
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
    defaultEffort: 'high',
  },
  {
    id: 'gemini-4-carbon',
    name: 'Gemini 4 Carbon',
    contextWindow: 1_048_576,
    reasoningEfforts: ['low', 'medium', 'high'],
    defaultEffort: 'medium',
  },
  {
    id: 'gemini-pro-orchestrator-neon',
    name: 'Orchestrator (Neon)',
    contextWindow: 1_048_576,
    reasoningEfforts: [],
  },
]

/** Aliases exposed by claude-agent-acp@0.117.1 through the `model` & `effort` session config options. */
const CLAUDE_CODE_FALLBACK_MODELS: readonly CatalogModelEntry[] = [
  { id: 'default', name: 'Default (recommended)', reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { id: 'opus', name: 'Opus 5.5', reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { id: 'sonnet', name: 'Sonnet 5.5', reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { id: 'haiku', name: 'Haiku 5.5', reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
]

/** Fallback catalog for TRAE CLI (`traecli` / `trae-cli`) before `model/list` live probe succeeds. */
const TRAE_FALLBACK_MODELS: readonly CatalogModelEntry[] = [
  {
    id: 'Doubao-Seed-2.0-Code',
    name: 'Doubao-Seed-2.0-Code',
    contextWindow: 256_000,
    reasoningEfforts: [],
  },
  {
    id: 'DeepSeek-V4-Pro',
    name: 'DeepSeek-V4-Pro',
    contextWindow: 128_000,
    reasoningEfforts: ['low', 'medium', 'high'],
    defaultEffort: 'medium',
  },
  {
    id: 'gpt-5.5',
    name: 'GPT-5.5',
    contextWindow: 400_000,
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
    defaultEffort: 'high',
  },
  {
    id: 'kimi-k2.6',
    name: 'Kimi-K2.6',
    contextWindow: 256_000,
    reasoningEfforts: ['low', 'medium', 'high'],
    defaultEffort: 'medium',
  },
]

const CODEX_ONLY_DEFAULTS = {
  approvalPolicy: 'never',
  sandbox: 'danger-full-access',
} as const satisfies Pick<ExternalRuntimeConfig, 'approvalPolicy' | 'sandbox'>

const AGY_DEFAULT_AUTH_METHODS: readonly ExternalRuntimeAuthMethod[] = [
  { id: 'oauth-personal', name: 'Google 个人账号', description: '使用本机已登录的个人 Google 账号' },
  { id: 'oauth-business', name: 'Gemini Enterprise', description: '使用 Gemini Enterprise 企业账号' },
  { id: 'gemini-api-key', name: 'Gemini API Key', description: '使用 GEMINI_API_KEY 与 GOOGLE_GEMINI_BASE_URL' },
  { id: 'agent-platform', name: 'Agent Platform (ADC)', description: '使用 Vertex AI / ADC 凭据' },
]

export const BUILTIN_RUNTIMES: readonly ExternalRuntimeSpec[] = [
  {
    id: 'codex',
    kind: 'codex-app-server',
    enabled: true,
    displayName: 'Codex',
    description: '通过 codex app-server 接入 OpenAI Codex，擅长仓库级代码工程与长程任务，支持推理强度调节与线程续接',
    providerId: 'codex-cli',
    command: 'codex',
    cliCommandAliases: ['codex'],
    ambientSessionEnvKeys: ['CODEX_THREAD_ID'],
    args: ['app-server', '--stdio'],
    env: {},
    stripSshEnv: false,
    defaultModel: 'gpt-6.1-sol',
    defaultReasoningEffort: 'xhigh',
    ...CODEX_ONLY_DEFAULTS,
    fallbackModels: CODEX_FALLBACK_MODELS,
    fallbackEffortsByModel: Object.fromEntries(CODEX_GPT_EFFORTS),
    defaultContextWindow: 400_000,
    swarmCapability: {
      supported: true,
      strategy: 'app-server-config',
      injectsOrchestrationGuidance: true,
    },
    preferredForNewBot: { priority: 2, defaultModel: 'gpt-6.1-sol', reasoningEffort: 'xhigh' },
    recommendedTierRouting: {
      lite: { weight: 30, model: 'gpt-6.1-sol', reasoningEffort: 'low' },
      standard: { weight: 30, model: 'gpt-6.1-sol', reasoningEffort: 'xhigh' },
      heavy: { weight: 30, model: 'gpt-6-astra', reasoningEffort: 'xhigh' },
    },
    profileCapabilitiesSpec: {
      supportsCliProfile: true,
      cliProfileHint: '例如 personal（对应 ~/.codex/<name>.config.toml 或 config.toml 中的 [profiles.<name>]）',
      supportsConfigFile: true,
      configFileHint: '~/.codex/personal.config.toml',
      supportsEnv: true,
      envHints: ['CODEX_HOME', 'OPENAI_BASE_URL', 'OPENAI_API_KEY'],
      supportsArgs: true,
      supportsAuthMethod: false,
      supportsExposeAsPreset: true,
    },
  },
  {
    id: 'agy',
    kind: 'acp',
    enabled: true,
    displayName: 'Antigravity',
    description: '通过 ACP 协议接入 Antigravity CLI，支持多模型切换与工具协作，适合通用研发与调研',
    providerId: 'agy-cli',
    command: 'agy',
    cliCommandAliases: ['agy', 'antigravity'],
    ambientSessionEnvKeys: ['ANTIGRAVITY_CONVERSATION_ID'],
    autoAuthMethodByEnv: { GEMINI_API_KEY: 'gemini-api-key' },
    args: ['acp', '--stdio'],
    env: {},
    stripSshEnv: true,
    defaultModel: 'gemini-4-neon',
    defaultReasoningEffort: 'high',
    ...CODEX_ONLY_DEFAULTS,
    fallbackModels: AGY_FALLBACK_MODELS,
    defaultContextWindow: 1_048_576,
    poolProcesses: true,
    swarmCapability: {
      supported: true,
      strategy: 'native-slash',
      requiresLeadingSlashPrompt: true,
    },
    preferredForNewBot: { priority: 1, defaultModel: 'gemini-4-neon', reasoningEffort: 'xhigh' },
    recommendedTierRouting: {
      lite: { weight: 70, model: 'gemini-4-neon', reasoningEffort: 'low' },
      standard: { weight: 70, model: 'gemini-4-neon', reasoningEffort: 'xhigh' },
      heavy: { weight: 70, model: 'gemini-4-carbon', reasoningEffort: 'high' },
    },
    profileCapabilitiesSpec: {
      supportsCliProfile: false,
      supportsConfigFile: true,
      configFileHint: '~/.config/proxy/agy/settings.json',
      supportsEnv: true,
      envHints: ['GOOGLE_GEMINI_BASE_URL', 'GEMINI_API_KEY', 'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION'],
      supportsArgs: true,
      supportsAuthMethod: true,
      defaultAuthMethods: AGY_DEFAULT_AUTH_METHODS,
      supportsExposeAsPreset: true,
    },
  },
  {
    id: 'claude-code',
    kind: 'acp',
    enabled: true,
    displayName: 'ClaudeCode',
    description: '通过 ACP 适配器接入 Anthropic Claude Code，擅长代码理解、重构与多步骤工程任务',
    providerId: 'claude-code-cli',
    command: 'npx',
    cliCommandAliases: ['claude', 'claude-code', 'claude-agent-acp'],
    ambientSessionEnvKeys: ['CLAUDE_SESSION_ID'],
    args: ['-y', '@agentclientprotocol/claude-agent-acp@0.117.1'],
    env: {},
    stripSshEnv: false,
    defaultModel: 'default',
    defaultReasoningEffort: '',
    ...CODEX_ONLY_DEFAULTS,
    fallbackModels: CLAUDE_CODE_FALLBACK_MODELS,
    swarmCapability: {
      supported: true,
      strategy: 'acp-session-meta',
      injectsOrchestrationGuidance: true,
    },
    skillLocations: [
      { defaultDir: '~/.claude/skills', envHomeKey: 'CLAUDE_CONFIG_DIR', envSubdir: 'skills' },
    ],
    profileCapabilitiesSpec: {
      supportsCliProfile: false,
      supportsConfigFile: true,
      configFileHint: '~/.claude/custom.settings.json',
      supportsEnv: true,
      envHints: ['ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CONFIG_DIR'],
      supportsArgs: true,
      supportsAuthMethod: false,
      supportsExposeAsPreset: true,
    },
  },
  {
    id: 'trae',
    kind: 'codex-app-server',
    enabled: true,
    displayName: 'Trae',
    description: '通过 traecli app-server 接入 TRAE CLI，支持多模型切换、推理强度调节与工程协作',
    providerId: 'trae-cli',
    command: 'traecli',
    commandCandidates: ['traecli', 'trae-cli'],
    cliCommandAliases: ['traecli', 'trae', 'trae-cli'],
    args: ['app-server', '--listen', 'stdio://'],
    env: {},
    stripSshEnv: false,
    defaultModel: 'Doubao-Seed-2.0-Code',
    defaultReasoningEffort: '',
    ...CODEX_ONLY_DEFAULTS,
    fallbackModels: TRAE_FALLBACK_MODELS,
    defaultContextWindow: 256_000,
    swarmCapability: {
      supported: true,
      strategy: 'app-server-config',
      injectsOrchestrationGuidance: true,
    },
    profileCapabilitiesSpec: {
      supportsCliProfile: true,
      cliProfileHint: '例如 work（对应 ~/.trae/<name>.traecli.toml）',
      supportsConfigFile: true,
      configFileHint: '~/.trae/work.traecli.toml',
      supportsEnv: true,
      envHints: ['TRAE_HOME'],
      supportsArgs: true,
      supportsAuthMethod: false,
      supportsExposeAsPreset: true,
    },
  },
]

function customRuntimeBase(override: ExternalRuntimeOverride): ExternalRuntimeSpec {
  if (!override.command) {
    throw new Error(`external runtime "${override.id}" is not built in and must declare a command`)
  }
  const defaultModel = override.defaultModel || 'default'
  return {
    id: override.id,
    kind: 'acp',
    enabled: true,
    displayName: override.id,
    description: '',
    providerId: `${override.id}-cli`,
    command: override.command,
    args: [],
    env: {},
    stripSshEnv: false,
    defaultModel,
    defaultReasoningEffort: '',
    ...CODEX_ONLY_DEFAULTS,
    fallbackModels: [{ id: defaultModel, name: defaultModel }],
  }
}

/**
 * Field-level merge. `args` replaces the base only when non-empty (the config
 * schema materializes omitted arrays as `[]`); `env` entries are layered.
 */
function mergeRuntime(base: ExternalRuntimeSpec, override: ExternalRuntimeOverride): ExternalRuntimeSpec {
  const defined = Object.fromEntries(
    Object.entries(override).filter(([, value]) => value !== undefined),
  ) as ExternalRuntimeOverride
  const { commandCandidates: baseCandidates, ...restBase } = base
  const keepCandidates = override.command === undefined ? baseCandidates : undefined
  return {
    ...restBase,
    ...defined,
    ...(keepCandidates ? { commandCandidates: keepCandidates } : {}),
    args: override.args && override.args.length > 0 ? [...override.args] : base.args,
    env: { ...base.env, ...override.env },
    ...(override.profiles && override.profiles.length > 0
      ? { profiles: [...override.profiles] }
      : base.profiles
        ? { profiles: base.profiles }
        : {}),
    ...(override.skillDirs && override.skillDirs.length > 0
      ? { skillDirs: [...override.skillDirs] }
      : base.skillDirs
        ? { skillDirs: base.skillDirs }
        : {}),
    fallbackModels: base.fallbackModels,
  }
}

function expandPathForHome(rawPath: string, homeDir: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed) return ''
  if (trimmed === '~') return homeDir
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return join(homeDir, trimmed.slice(2))
  }
  return resolve(trimmed)
}

/**
 * Resolve all extra agent-specific global skills root directories for a runtime,
 * combining built-in `skillLocations` (with runtime/host/profile env overrides such
 * as `CLAUDE_CONFIG_DIR`) and any user-configured `skillDirs`.
 */
export function resolveRuntimeSkillDirs(
  spec: Pick<ExternalRuntimeSpec, 'env' | 'skillLocations' | 'skillDirs'>,
  profiles: readonly { readonly env?: Readonly<Record<string, string>> }[] = [],
  options: { readonly homeDir?: string; readonly env?: NodeJS.ProcessEnv } = {},
): string[] {
  const homeDir = options.homeDir ?? homedir()
  const hostEnv = options.env ?? process.env
  const dirs = new Set<string>()

  const addDir = (raw?: string): void => {
    const expanded = raw ? expandPathForHome(raw, homeDir) : ''
    if (expanded) dirs.add(expanded)
  }

  for (const loc of spec.skillLocations ?? []) {
    const subdir = loc.envSubdir?.trim() || 'skills'
    const baseEnvHome = loc.envHomeKey
      ? spec.env[loc.envHomeKey]?.trim() || hostEnv[loc.envHomeKey]?.trim()
      : undefined
    if (baseEnvHome) {
      addDir(join(expandPathForHome(baseEnvHome, homeDir), subdir))
    } else {
      addDir(loc.defaultDir)
    }

    if (loc.envHomeKey) {
      for (const profile of profiles) {
        const profileEnvHome = profile.env?.[loc.envHomeKey]?.trim()
        if (profileEnvHome) {
          addDir(join(expandPathForHome(profileEnvHome, homeDir), subdir))
        }
      }
    }
  }

  for (const raw of spec.skillDirs ?? []) {
    addDir(raw)
  }

  return [...dirs]
}

/** Merge user runtime entries over the built-ins by id; new ids add ACP (or codex) runtimes. */
export function resolveRuntimeSpecs(overrides: readonly ExternalRuntimeOverride[]): ExternalRuntimeSpec[] {
  const resolved = new Map<string, ExternalRuntimeSpec>(BUILTIN_RUNTIMES.map((spec) => [spec.id, spec]))
  const seen = new Set<string>()
  for (const override of overrides) {
    if (seen.has(override.id)) {
      throw new Error(`external runtime "${override.id}" is configured more than once`)
    }
    seen.add(override.id)
    const base = resolved.get(override.id) ?? customRuntimeBase(override)
    resolved.set(override.id, mergeRuntime(base, override))
  }
  return [...resolved.values()]
}

/**
 * Monotonic generation of the WorkMate runtime environment contract injected by
 * `buildRuntimeEnv`. Bump whenever critical runtime env invariants change (e.g. v2
 * enforces `identity-shims` PATH priority plus `ZDOTDIR`/`BASH_ENV` subshell guards)
 * so adopted agents from older generations recycle cleanly once their active turn finishes.
 */
export const RUNTIME_ENV_GENERATION = 2

const INHERITED_SESSION_ENV_KEYS = [
  'DSH_SESSION_ID',
  'DSH_IN_AGENT_SESSION',
  'WORKMATE_SESSION_PROOF',
  'ANTIGRAVITY_CONVERSATION_ID',
  'ANTIGRAVITY_TRAJECTORY_ID',
] as const

const CLI_SESSION_PROOF_DOMAIN = 'workmate-cli-session:v1:'

function deriveSessionProofForRuntime(
  workmateDataDir: string,
  sessionId: string,
): string | undefined {
  const cleanSessionId = sessionId.trim()
  if (!cleanSessionId) return undefined
  const endpointFile =
    process.env.WORKMATE_ENDPOINT_FILE?.trim() || join(workmateDataDir, 'cli-endpoint.json')
  if (!existsSync(endpointFile)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(endpointFile, 'utf8')) as { token?: unknown }
    const token = typeof parsed?.token === 'string' ? parsed.token.trim() : ''
    if (token.length < 32) return undefined
    return createHmac('sha256', token)
      .update(`${CLI_SESSION_PROOF_DOMAIN}${cleanSessionId}`, 'utf8')
      .digest('base64url')
  } catch {
    // Non-fatal fallback: endpoint file may not exist yet in isolated unit tests.
    return undefined
  }
}

export function computeRuntimeEnvFingerprint(env: NodeJS.ProcessEnv): string {
  const pathParts = String(env.PATH ?? '')
    .split(delimiter)
    .filter(Boolean)
    .slice(0, 2)
  return JSON.stringify([
    pathParts,
    env.WORKMATE_IDENTITY_SHIMS_DIR ?? '',
    env.WORKMATE_BIN_DIR ?? '',
    env.ZDOTDIR ?? '',
    env.BASH_ENV ?? '',
  ])
}

/** Child environment for a runtime process: host env (stripped of inherited session IDs) + identity shims / bridge CLI PATH + shell PATH guards + configured env, optionally SSH-stripped. */
export function buildRuntimeEnv(
  spec: ExternalRuntimeConfig,
  extraEnv?: Readonly<Record<string, string>>,
): NodeJS.ProcessEnv {
  const workmateHome =
    process.env.WORKMATE_HOME?.trim() ||
    process.env.DSH_HOME?.trim() ||
    join(homedir(), '.workmate')
  const workmateDataDir = join(workmateHome, 'workmate')
  const workmateIdentityShimsDir = join(workmateDataDir, 'identity-shims')
  const workmateBinDir = join(workmateDataDir, 'bin')
  const identityShellDir = join(workmateDataDir, 'identity-shell')
  const zshHookDir = join(identityShellDir, 'zsh')
  const bashHookFile = join(identityShellDir, 'bash-env.sh')
  const userLocalBinDir = join(homedir(), '.local', 'bin')
  const traeBinDir = join(homedir(), '.trae', 'bin')

  // Always keep WorkMate's identity-shims and bin ahead of any spec/profile/host PATH entries.
  const rawPathSources = [
    extraEnv?.PATH,
    spec.env.PATH,
    userLocalBinDir,
    traeBinDir,
    process.env.PATH,
  ]
  const pathParts = [
    workmateIdentityShimsDir,
    workmateBinDir,
    ...rawPathSources.flatMap((src) => (src ? src.split(delimiter).filter(Boolean) : [])),
  ]
  const dedupedPath = [...new Set(pathParts)].join(delimiter)

  // Never propagate ambient parent/host session IDs into newly spawned external
  // CLI processes; each runtime injects its own canonical session context via extraEnv.
  const sanitizedHostEnv: NodeJS.ProcessEnv = { ...process.env }
  for (const key of INHERITED_SESSION_ENV_KEYS) {
    delete sanitizedHostEnv[key]
  }
  delete sanitizedHostEnv.WORKMATE_IDENTITY_BYPASS_SHIMS

  const merged: NodeJS.ProcessEnv = {
    ...sanitizedHostEnv,
    ...spec.env,
    ...(extraEnv ?? {}),
    PATH: dedupedPath,
    WORKMATE_IDENTITY_SHIMS_DIR: workmateIdentityShimsDir,
    WORKMATE_BIN_DIR: workmateBinDir,
    WORKMATE_HOST_HOME: sanitizedHostEnv.WORKMATE_HOST_HOME?.trim() || homedir(),
  }

  // Dedicated per-session runtimes (e.g. codex / dedicated ACP) pass `DSH_SESSION_ID`
  // via `extraEnv`; sign a matching per-session HMAC proof when the local endpoint token
  // is available so the server can reject forged bare-sessionId CLI requests.
  const boundSessionId = extraEnv?.DSH_SESSION_ID?.trim()
  if (boundSessionId && !extraEnv?.WORKMATE_SESSION_PROOF) {
    const proof = deriveSessionProofForRuntime(workmateDataDir, boundSessionId)
    if (proof) {
      merged.WORKMATE_SESSION_PROOF = proof
    }
  }

  // On POSIX, route login/interactive subshells (e.g. macOS `zsh -lc` running `/etc/zprofile`
  // path_helper or `~/.zprofile`/`~/.zshrc` PATH overrides) through WorkMate's shell hooks so
  // `identity-shims` stays at the front of PATH while preserving the user's own dotfiles.
  if (process.platform !== 'win32') {
    const hasExplicitZdotdir =
      Object.prototype.hasOwnProperty.call(spec.env, 'ZDOTDIR') ||
      (extraEnv !== undefined && Object.prototype.hasOwnProperty.call(extraEnv, 'ZDOTDIR'))
    if (!hasExplicitZdotdir && existsSync(join(zshHookDir, '.zshenv'))) {
      const prevZdotdir = merged.ZDOTDIR?.trim()
      if (prevZdotdir && resolve(prevZdotdir) !== resolve(zshHookDir)) {
        merged.WORKMATE_ORIG_ZDOTDIR = prevZdotdir
      }
      merged.ZDOTDIR = zshHookDir
    }

    const hasExplicitBashEnv =
      Object.prototype.hasOwnProperty.call(spec.env, 'BASH_ENV') ||
      (extraEnv !== undefined && Object.prototype.hasOwnProperty.call(extraEnv, 'BASH_ENV'))
    if (!hasExplicitBashEnv && existsSync(bashHookFile)) {
      const prevBashEnv = merged.BASH_ENV?.trim()
      if (prevBashEnv && resolve(prevBashEnv) !== resolve(bashHookFile)) {
        merged.WORKMATE_ORIG_BASH_ENV = prevBashEnv
      }
      merged.BASH_ENV = bashHookFile
    }
  }

  return spec.stripSshEnv ? stripSshSessionEnv(merged) : merged
}

function isRunnableFile(filePath: string): boolean {
  try {
    accessSync(filePath, process.platform === 'win32' ? constants.F_OK : constants.X_OK)
    return statSync(filePath).isFile()
  } catch {
    return false
  }
}

function candidateFilenames(candidate: string, env: NodeJS.ProcessEnv): readonly string[] {
  if (process.platform !== 'win32') return [candidate]
  if (/\.[a-z0-9]+$/i.test(candidate)) return [candidate]
  const rawExts = (env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
  const exts = rawExts.length > 0 ? rawExts : ['.exe', '.cmd', '.bat']
  return [candidate, ...exts.map((ext) => `${candidate}${ext.toLowerCase()}`), ...exts.map((ext) => `${candidate}${ext}`)]
}

/** Return the full executable path if `command` exists and is runnable on `env.PATH`, else `undefined`. */
export function findRunnableBinary(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const trimmed = command.trim()
  if (!trimmed) return undefined
  const variants = candidateFilenames(trimmed, env)
  if (isAbsolute(trimmed) || trimmed.includes('/') || trimmed.includes('\\')) {
    for (const variant of variants) {
      if (isRunnableFile(variant)) return variant
    }
    return undefined
  }
  const searchDirs = (env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean)
  for (const dir of searchDirs) {
    for (const variant of variants) {
      const fullPath = join(dir, variant)
      if (isRunnableFile(fullPath)) return fullPath
    }
  }
  return undefined
}

/**
 * Resolve the executable command for a runtime. When `spec.commandCandidates` is
 * present (e.g. `['traecli', 'trae-cli']` for TRAE CLI), picks the
 * first runnable binary on `env.PATH`, falling back to `spec.command` if absent.
 */
export function resolveRuntimeCommand(
  spec: ExternalRuntimeSpec,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const candidates = spec.commandCandidates
  if (!candidates || candidates.length === 0) return spec.command
  for (const candidate of candidates) {
    const resolved = findRunnableBinary(candidate, env)
    if (resolved) return resolved
  }
  return spec.command
}

export function contextWindowFor(spec: ExternalRuntimeSpec, modelId: string): number | undefined {
  return spec.fallbackModels.find((m) => m.id === modelId)?.contextWindow ?? spec.defaultContextWindow
}
