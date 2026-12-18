import { spawn, type ChildProcess } from 'node:child_process'
import { createInterface, type Interface } from 'node:readline'
import { resolveSafeCwd } from './env.js'
import type {
  JsonRpcMessage,
  JsonRpcTransport,
  StdioExitDiagnosticContext,
  StdioProcessExitInfo,
  StdioTransportOptions,
} from './types.js'

const MAX_STDERR_BYTES = 4096
const KILL_GRACE_MS = 2000
const STDIO_PROCESS_EXIT_SYMBOL = Symbol.for('workmate.stdio.processExitError')

/**
 * Raised when a managed stdio child process terminates unexpectedly or breaks its
 * stdin pipe while not explicitly closed. Tagged with a global symbol so identity
 * survives across hot-reload bundle swaps.
 */
export class StdioProcessExitError extends Error {
  readonly [STDIO_PROCESS_EXIT_SYMBOL] = true
  readonly label: string
  readonly pid?: number
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
  readonly reason: 'exit' | 'stdin_error'
  readonly diagnostics?: string

  constructor(message: string, info: StdioProcessExitInfo) {
    super(message)
    this.name = 'StdioProcessExitError'
    this.label = info.label
    if (info.pid !== undefined) this.pid = info.pid
    this.code = info.code
    this.signal = info.signal
    this.reason = info.reason
    if (info.diagnostics) this.diagnostics = info.diagnostics
  }
}

export function isStdioProcessExitError(error: unknown): error is StdioProcessExitError {
  if (error instanceof StdioProcessExitError) return true
  if (!(error instanceof Error)) return false
  return (error as unknown as Record<symbol, unknown>)[STDIO_PROCESS_EXIT_SYMBOL] === true
}

/**
 * Shared newline-delimited JSON-RPC stdio transport with EPIPE protection,
 * single-flight graceful child termination (SIGTERM -> grace -> SIGKILL),
 * bounded stderr tail capture, optional external exit log fallback, and
 * isolated listener dispatch.
 */
export class StdioJsonRpcTransport implements JsonRpcTransport {
  protected readonly child: ChildProcess
  private readonly rl: Interface
  private readonly label: string
  private readonly detachedProcessGroup: boolean
  private readonly readExitDiagnostics?: (ctx: StdioExitDiagnosticContext) => string | undefined
  private readonly messageListeners = new Set<(message: JsonRpcMessage) => void>()
  private readonly closeListeners = new Set<(error?: Error) => void>()
  private stderrTail = ''
  private closed = false
  private closePromise?: Promise<void>

  constructor(options: StdioTransportOptions) {
    const cwd = options.resolveCwd ? resolveSafeCwd(options.cwd) : options.cwd
    this.label = options.label ?? options.command
    this.readExitDiagnostics = options.readExitDiagnostics
    const needsWindowsShell =
      process.platform === 'win32' && !/\.exe$/i.test(options.command)
    this.detachedProcessGroup = process.platform !== 'win32'
    this.child = spawn(options.command, [...options.args], {
      cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      ...(this.detachedProcessGroup ? { detached: true } : {}),
      ...(needsWindowsShell ? { shell: true } : {}),
    })

    this.child.stderr?.on('data', (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-MAX_STDERR_BYTES)
    })

    if (!this.child.stdout || !this.child.stdin) {
      throw new Error(`${this.label} stdio pipes unavailable`)
    }

    this.rl = createInterface({ input: this.child.stdout })
    this.rl.on('line', (line) => this.handleLine(line))

    this.child.stdin.on('error', (err) => {
      if (this.closed) return
      this.notifyClosed(
        this.buildExitError('stdin_error', `${this.label} stdin error: ${err.message}`),
      )
    })

    this.child.once('error', (err) => {
      this.notifyClosed(new Error(`${this.label} spawn error: ${err.message}`))
    })

    this.child.once('exit', (code, signal) => {
      if (this.closed) {
        this.notifyClosed(undefined)
        return
      }
      this.notifyClosed(
        this.buildExitError(
          'exit',
          `${this.label} exited unexpectedly (code=${code}, signal=${signal})`,
          code,
          signal,
        ),
      )
    })
  }

  private buildExitError(
    reason: 'exit' | 'stdin_error',
    headline: string,
    code: number | null = this.child.exitCode,
    signal: NodeJS.Signals | null = this.child.signalCode,
  ): StdioProcessExitError {
    const diagCtx: StdioExitDiagnosticContext = {
      ...(this.child.pid !== undefined ? { pid: this.child.pid } : {}),
      code,
      signal,
      reason,
    }
    const detail = this.resolveExitDiagnostics(diagCtx)
    const suffix = detail ? `\n${detail}` : ''
    return new StdioProcessExitError(`${headline}${suffix}`, {
      label: this.label,
      ...diagCtx,
      ...(detail ? { diagnostics: detail } : {}),
    })
  }

  private resolveExitDiagnostics(ctx: StdioExitDiagnosticContext): string {
    const stderrDetail = this.stderrTail.trim()
    if (stderrDetail) return stderrDetail
    if (!this.readExitDiagnostics) return ''
    try {
      return this.readExitDiagnostics(ctx)?.trim() ?? ''
    } catch {
      // Non-fatal: diagnostic log fallback must never block transport teardown.
      return ''
    }
  }

  send(message: JsonRpcMessage): void {
    if (this.closed || !this.child.stdin || this.child.stdin.destroyed || this.child.stdin.writableEnded) {
      throw new Error(`${this.label} transport is closed`)
    }
    try {
      this.child.stdin.write(`${JSON.stringify(message)}\n`)
    } catch (err) {
      const error = this.buildExitError(
        'stdin_error',
        `${this.label} stdin write failed: ${err instanceof Error ? err.message : String(err)}`,
      )
      this.notifyClosed(error)
      throw error
    }
  }

  onMessage(listener: (message: JsonRpcMessage) => void): () => void {
    this.messageListeners.add(listener)
    return () => {
      this.messageListeners.delete(listener)
    }
  }

  onClose(listener: (error?: Error) => void): () => void {
    this.closeListeners.add(listener)
    return () => {
      this.closeListeners.delete(listener)
    }
  }

  async close(): Promise<void> {
    this.closed = true
    this.rl.close()
    await this.terminateChild()
    this.notifyClosed(undefined)
  }

  private signalChild(signal: NodeJS.Signals): void {
    const pid = this.child.pid
    if (this.detachedProcessGroup && pid !== undefined && pid > 0) {
      try {
        process.kill(-pid, signal)
        return
      } catch {
        // Process group may already be gone; fall back to direct child signal.
      }
    }
    this.child.kill(signal)
  }

  private terminateChild(): Promise<void> {
    if (this.closePromise) return this.closePromise
    this.closePromise = (async () => {
      try {
        this.child.stdin?.end()
      } catch {
        // Pipe already closed.
      }
      if (this.child.exitCode !== null || this.child.signalCode !== null) {
        return
      }
      await new Promise<void>((resolve) => {
        let settled = false
        const done = () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve()
        }
        const timer = setTimeout(() => {
          try {
            this.signalChild('SIGKILL')
          } catch {
            // Process already exited.
          }
          done()
        }, KILL_GRACE_MS)
        timer.unref?.()
        this.child.once('exit', done)
        try {
          this.signalChild('SIGTERM')
        } catch {
          done()
        }
      })
    })()
    return this.closePromise
  }

  private handleLine(line: string): void {
    const trimmed = line.trim()
    if (!trimmed) return
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      return
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
    const msg = parsed as JsonRpcMessage
    for (const listener of [...this.messageListeners]) {
      try {
        listener(msg)
      } catch {
        // Isolate callback failures from the stdio read loop.
      }
    }
  }

  private notifyClosed(error?: Error): void {
    this.closed = true
    this.rl.close()
    if (this.child.exitCode === null && this.child.signalCode === null) {
      void this.terminateChild()
    }
    for (const listener of [...this.closeListeners]) {
      try {
        listener(error)
      } catch {
        // Isolate teardown listener failures.
      }
    }
    this.closeListeners.clear()
    this.messageListeners.clear()
  }
}
