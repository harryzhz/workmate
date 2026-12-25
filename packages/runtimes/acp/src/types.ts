export interface AcpTokenUsage {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly totalTokens?: number
  readonly cacheReadTokens?: number
  readonly cacheWriteTokens?: number
  readonly reasoningTokens?: number
  readonly contextUsed?: number
  readonly contextSize?: number
}

export interface AcpThoughtLevelInfo {
  readonly id: string
  readonly name: string
}

export interface AcpModelInfo {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly thoughtLevels?: readonly AcpThoughtLevelInfo[]
  readonly defaultThoughtLevel?: string
}

export interface AcpModeInfo {
  readonly id: string
  readonly name: string
  readonly description?: string
}

export interface AcpAvailableCommand {
  readonly name: string
  readonly description?: string
  readonly inputHint?: string
}

export interface AcpCatalogSnapshot {
  readonly models: readonly AcpModelInfo[]
  readonly modes: readonly AcpModeInfo[]
  readonly authMethods?: readonly AcpAuthMethod[]
  readonly thoughtLevels?: readonly AcpThoughtLevelInfo[]
  readonly availableCommands?: readonly AcpAvailableCommand[]
  readonly currentModelId?: string
  readonly currentModeId?: string
  readonly currentThoughtLevel?: string
  /**
   * Set when models are exposed as a session config option (category `model`);
   * switching then goes through `session/set_config_option` instead of `session/set_model`.
   */
  readonly modelConfigOptionId?: string
  /**
   * Set when reasoning / thinking effort is exposed as a session config option
   * (category `thought_level`, e.g. `thought_level` in Antigravity or `effort` in ClaudeCode).
   */
  readonly thoughtConfigOptionId?: string
  /**
   * Set when session modes are exposed as a session config option (category `mode`);
   * switching then goes through `session/set_config_option` instead of `session/set_mode`.
   */
  readonly modeConfigOptionId?: string
}

/** Mid-turn steering wire protocol supported by an ACP server. */
export type AcpSteeringMode = 'extension' | 'concurrent_prompt' | 'none'

export interface AcpSteerResult {
  readonly status: 'steered' | 'not-running' | 'unsupported'
}

/** Capabilities negotiated during `initialize`, reduced to what session recovery needs. */
export interface AcpAgentCapabilities {
  /** Agent declares `session/load` (replays history, then continues the session). */
  readonly loadSession: boolean
  /**
   * `session/resume` support: `supported` when declared in `sessionCapabilities`,
   * `unsupported` when `sessionCapabilities` is declared without it, `unknown`
   * when the agent does not declare session capabilities at all.
   */
  readonly resume: 'supported' | 'unsupported' | 'unknown'
  readonly promptImage: boolean
  /** Agent declares `session/close` in `sessionCapabilities`. */
  readonly closeSession?: boolean
  /** Mid-turn steering protocol supported by the agent (`extension` = `_session/steering`, `concurrent_prompt` = overlapping `session/prompt`). */
  readonly steering?: AcpSteeringMode
  /** Agent declares `session/options` for sessionless catalog discovery. */
  readonly sessionOptions?: boolean
  /**
   * Agent declares systemPrompt support via `sessionCapabilities.systemPrompt`
   * (`'append'` | `'override'`) or Antigravity `_meta.antigravity.systemPrompt.append`
   * (`'agy-meta-append'`); `'none'` when absent.
   */
  readonly systemPrompt?: 'none' | 'append' | 'override' | 'agy-meta-append'
  /** Agent declares `session/set_title` in `sessionCapabilities.title`. */
  readonly setTitle?: boolean
  /** Agent declares `auth/status` in `agentCapabilities.auth.status`. */
  readonly authStatus?: boolean
  /** Agent declares `quota/status` / `quota/status_update` in `agentCapabilities.quota`. */
  readonly quota?: boolean
}

export interface AcpSystemPromptInput {
  readonly mode?: 'append' | 'override'
  readonly text: string
}

export interface AcpAuthStatusSnapshot {
  readonly state: string
  readonly methodId?: string
  readonly message?: string
  readonly raw: unknown
}

export interface AcpQuotaMeter {
  readonly id: string
  readonly name?: string
  readonly kind?: string
  readonly unit?: string
  readonly used?: number
  readonly limit?: number
  readonly remaining?: number
  readonly utilization?: number
  readonly resetsAt?: string
  readonly windowSeconds?: number
  readonly exceeded?: boolean
}

export interface AcpQuotaPool {
  readonly id: string
  readonly name?: string
  readonly status?: string
  readonly url?: string
  readonly meters: readonly AcpQuotaMeter[]
}

export interface AcpQuotaSnapshot {
  readonly pools: readonly AcpQuotaPool[]
  readonly raw: unknown
}

export interface AcpAuthMethod {
  readonly id: string
  readonly name: string
  readonly description?: string
}

export interface AcpInitializeResult {
  readonly protocolVersion?: number
  readonly agentCapabilities: AcpAgentCapabilities
  readonly authMethods: readonly AcpAuthMethod[]
  readonly agentInfo?: { readonly name?: string; readonly version?: string }
  readonly raw: unknown
}

export type AcpPromptBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly mimeType: string; readonly data: string }

export interface AcpDiffHunk {
  readonly path: string
  readonly oldText: string | null
  readonly newText: string
}

export interface AcpActiveToolCall {
  rawName?: string
  title?: string
  kind?: string
  rawInput?: unknown
  locations: Array<{ path: string; line?: number }>
  diffs: AcpDiffHunk[]
  terminalOutput?: string
  exitCode?: number | null
  started: boolean
  emittedName?: string
}

export type AcpTurnEvent =
  | { readonly type: 'text-delta'; readonly text: string }
  | { readonly type: 'reasoning-delta'; readonly text: string }
  | {
      readonly type: 'tool-start'
      readonly callId: string
      readonly name: string
      readonly arguments: string
    }
  | {
      readonly type: 'tool-complete'
      readonly callId: string
      readonly name: string
      readonly output: string
      readonly isError: boolean
      readonly meta?: Record<string, unknown>
    }
  | { readonly type: 'usage'; readonly usage: AcpTokenUsage }
  | { readonly type: 'context-usage'; readonly used: number; readonly size?: number }
  | { readonly type: 'title'; readonly title: string }

export interface AcpPermissionOption {
  readonly optionId: string
  readonly name: string
  /** Absent on malformed input. Never invent a grant from the option id or display name. */
  readonly kind?: string
}

export interface AcpPermissionRequest {
  readonly sessionId?: string
  readonly callId?: string
  readonly toolName: string
  readonly reason: string
  readonly options: readonly AcpPermissionOption[]
  readonly rawParams: unknown
}

export type AcpPermissionOutcome =
  | { readonly outcome: 'selected'; readonly optionId: string }
  | { readonly outcome: 'cancelled' }

export interface AcpTurnHandlers {
  readonly onEvent?: (event: AcpTurnEvent) => void
  readonly onPermission?: (
    request: AcpPermissionRequest,
    signal: AbortSignal,
  ) => Promise<AcpPermissionOutcome>
  readonly onElicitation?: (
    request: AcpElicitationRequest,
    signal: AbortSignal,
  ) => Promise<AcpElicitationOutcome>
}

export interface AcpTurnResult {
  readonly text: string
  readonly stopReason: string
  readonly usage?: AcpTokenUsage
}

export interface AcpTurnRunOptions {
  /**
   * Optional per-turn override for the base prompt idle timeout (ms).
   * Used for long-running orchestrated turns (e.g. Swarm mode) without altering the
   * shared client's default idle timeout for other multiplexed sessions.
   */
  readonly idleTimeoutMs?: number
}

export interface AcpStartOptions {
  readonly sessionId?: string
  /** Optional per-session working directory; defaults to the client's root `cwd`. */
  readonly cwd?: string
  readonly modelId?: string
  readonly thoughtLevel?: string
  readonly modeId?: string
  readonly authMethodId?: string
  /** Optional ACP `_meta` object forwarded on `session/new`, `session/resume`, and `session/load`. */
  readonly sessionMeta?: Readonly<Record<string, unknown>>
  /**
   * Optional session-level system prompt forwarded on `session/new`, `session/resume`,
   * and `session/load` when the agent advertises `sessionCapabilities.systemPrompt`.
   */
  readonly systemPrompt?: AcpSystemPromptInput
}

/** Handle to one multiplexed ACP session hosted on a shared `AcpRuntimeClient`. */
export interface AcpSessionHandle {
  readonly sessionId: string
  readonly isOpen: boolean
  readonly catalog: AcpCatalogSnapshot | undefined
  readonly steeringMode: AcpSteeringMode
  setModel(modelId: string): Promise<void>
  setThoughtLevel(thoughtLevel: string): Promise<void>
  setMode(modeId: string): Promise<void>
  setTitle(title: string): Promise<void>
  runTurn(
    prompt: readonly AcpPromptBlock[],
    handlers?: AcpTurnHandlers,
    signal?: AbortSignal,
    options?: AcpTurnRunOptions,
  ): Promise<AcpTurnResult>
  steerTurn(prompt: readonly AcpPromptBlock[], signal?: AbortSignal): Promise<AcpSteerResult>
  close(): Promise<void>
}

export interface AcpUnexpectedExitSessionRef {
  readonly sessionId: string
  readonly cwd: string
}

export interface AcpUnexpectedExitEvent {
  readonly error: Error
  readonly activeSessionIds: readonly string[]
  readonly inFlightSessions: readonly AcpUnexpectedExitSessionRef[]
}

export interface AcpTransportFactoryOptions {
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: NodeJS.ProcessEnv
  readonly readExitDiagnostics?: (ctx: StdioExitDiagnosticContext) => string | undefined
}

export interface AcpRuntimeOptions {
  readonly cwd: string
  /** Executable that speaks ACP over stdio, e.g. `agy` or `npx`. */
  readonly command: string
  /** Arguments that put the executable into ACP stdio mode. */
  readonly args: readonly string[]
  /** Child environment; defaults to `process.env`. Passed through unchanged. */
  readonly env?: NodeJS.ProcessEnv
  /** Optional ACP authentication method id to invoke right after `initialize` (e.g. `gemini-api-key`). */
  readonly authMethodId?: string
  /** Optional default ACP `_meta` object forwarded on `session/new`, `session/resume`, and `session/load`. */
  readonly sessionMeta?: Readonly<Record<string, unknown>>
  /**
   * Allow `startOrResume` / `openSession` to send `modelId` even when it is absent from
   * the initial `session/new` advertised list (used for custom proxy profiles where the
   * agent accepts arbitrary model IDs beyond its default picker, e.g. Claude Code).
   */
  readonly allowUnlistedModel?: boolean
  readonly requestTimeoutMs?: number
  /**
   * Idle timeout (ms) for an in-flight `session/prompt` turn when no `session/update`
   * or permission activity arrives and no tool call is open. Defaults to 30 minutes; set `0` to disable.
   */
  readonly promptIdleTimeoutMs?: number
  /**
   * Idle timeout (ms) while one or more tool calls remain open (`openTools > 0`)
   * without intermediate `session/update` notifications. Defaults to 2 hours;
   * automatically extended (capped at 24 hours) when an open tool declares a longer wait/timeout.
   */
  readonly activeToolIdleTimeoutMs?: number
  /**
   * Grace timeout (ms) after an external abort sends `session/cancel` before forcibly
   * settling the pending `session/prompt` request. Defaults to 5 seconds.
   */
  readonly cancelGraceTimeoutMs?: number
  /**
   * Advertise `clientCapabilities.elicitation.form: {}` during `initialize` so ACP agents
   * can submit interactive structured form questions via `elicitation/create`. Defaults to `true`.
   */
  readonly enableFormElicitation?: boolean
  readonly clientName?: string
  readonly clientVersion?: string
  readonly logger?: (message: string) => void
  /** Fallback diagnostic reader invoked when the child process exits unexpectedly with empty stderr. */
  readonly readExitDiagnostics?: (ctx: StdioExitDiagnosticContext) => string | undefined
  /** Invoked when the underlying transport exits unexpectedly while not explicitly closed. */
  readonly onUnexpectedExit?: (event: AcpUnexpectedExitEvent) => void
  /** Invoked when the server pushes an ACP `quota/status_update` notification. */
  readonly onQuotaStatusUpdate?: (snapshot: AcpQuotaSnapshot) => void
  readonly transportFactory?: (options: AcpTransportFactoryOptions) => AcpJsonRpcTransport
}

import type {
  AcpElicitationOutcome,
  AcpElicitationRequest,
} from './elicitation.js'
import type {
  JsonRpcError,
  JsonRpcMessage,
  JsonRpcTransport,
  StdioExitDiagnosticContext,
} from '@workmate/runtime-shared-stdio'

export type AcpJsonRpcError = JsonRpcError
export type AcpJsonRpcMessage = JsonRpcMessage
export type AcpJsonRpcTransport = JsonRpcTransport
