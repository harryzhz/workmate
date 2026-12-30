import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import {
  CodexStdioTransport,
  type CodexTransportFactoryOptions,
  type JsonRpcTransport,
} from '@workmate/runtime-codex'
import { BUILTIN_RUNTIMES, type ExternalRuntimeSpec } from '../config.js'
import { expandUserPath } from '../profile-store.js'
import { quotaFileVersions } from './launch-version.js'

const IDLE_MS = 60_000

function launchVersion(options: CodexTransportFactoryOptions): string {
  const home = expandUserPath(options.env.TRAE_HOME || '~/.trae')
  return quotaFileVersions([options.cliBin, join(home, 'traecli.toml'), join(home, 'auth.json')])
}

/**
 * One unopened stdio channel per built-in TRAE runtime. No RPC, account or quota
 * is requested until the foreground probe claims it. Never share a session client.
 */
export class TraeQuotaTransport {
  private idle?: {
    options: CodexTransportFactoryOptions
    version: string
    transport: JsonRpcTransport
    detach: () => void
  }

  static forBuiltin(spec: ExternalRuntimeSpec, warn?: (message: string) => void) {
    if (spec.id !== 'trae' || !spec.commandCandidates) return undefined
    const builtin = BUILTIN_RUNTIMES.find(entry => entry.id === spec.id)
    if (!builtin || spec.command !== builtin.command || !isDeepStrictEqual(spec.args, builtin.args) ||
      !isDeepStrictEqual(spec.commandCandidates, builtin.commandCandidates) || Object.keys(spec.env).length) {
      return undefined
    }
    return new TraeQuotaTransport(warn)
  }

  constructor(
    private readonly warn: (message: string) => void = message => process.emitWarning(message),
    private readonly spawn = (options: CodexTransportFactoryOptions): JsonRpcTransport =>
      new CodexStdioTransport(options),
  ) {}

  prepare(options: CodexTransportFactoryOptions, signal?: AbortSignal): void {
    if (this.idle || signal?.aborted) return
    let version: string
    let transport: JsonRpcTransport
    try {
      version = launchVersion(options)
      transport = this.spawn(options)
    } catch {
      // Optional preparation must not fail model discovery or discard a valid reading.
      this.warn('TRAE 额度进程预启动失败，本次按需启动')
      return
    }
    const discard = () => {
      if (this.idle?.transport === transport) void this.dispose()
    }
    const timer = setTimeout(discard, IDLE_MS)
    timer.unref?.()
    const off = transport.onClose(() => {
      if (this.idle?.transport !== transport) return
      this.warn('TRAE 备用额度进程意外退出，本次按需启动')
      discard()
    })
    signal?.addEventListener('abort', discard, { once: true })
    this.idle = {
      // Match the values passed at spawn, even when a caller mutates its launch plan.
      options: { ...options, args: [...options.args], env: { ...options.env } },
      version, transport,
      detach: () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', discard)
        off()
      },
    }
  }

  get probeOptions() {
    return {
      logger: this.warn,
      takePreparedTransport: (options: CodexTransportFactoryOptions) => this.take(options, 'prepared'),
      transportFactory: this.spawn,
    }
  }

  take(options: CodexTransportFactoryOptions, mode: 'prepared' | 'any' = 'any'): JsonRpcTransport | undefined {
    const idle = this.idle
    if (idle && isDeepStrictEqual(idle.options, options)) {
      try {
        if (idle.version === launchVersion(options)) {
          this.idle = undefined
          idle.detach()
          return idle.transport
        }
      } catch {
        // No safe match without the original file identities.
        this.warn('无法确认 TRAE 启动配置，重新启动额度进程')
      }
    }
    void this.dispose()
    return mode === 'prepared' ? undefined : this.spawn(options)
  }

  async dispose(): Promise<void> {
    const idle = this.idle
    if (!idle) return
    this.idle = undefined
    idle.detach()
    try {
      await idle.transport.close()
    } catch {
      this.warn('TRAE 备用额度进程关闭失败')
    }
  }
}
