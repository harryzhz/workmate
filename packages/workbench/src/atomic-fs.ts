import { chmodSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

let atomicTempSeq = 0

export interface AtomicWriteOptions {
  /** Optional POSIX file mode (e.g. `0o600`, `0o644`, `0o755`). */
  readonly mode?: number
  /** Optional POSIX directory mode passed to `mkdirSync(..., { recursive: true })`. */
  readonly dirMode?: number
  /** Override platform check (defaults to `process.platform`), mainly for tests. */
  readonly platform?: NodeJS.Platform
}

/**
 * Atomically writes UTF-8 text to `filePath` via a unique sibling temp file and rename.
 * Uses a monotonic sequence counter alongside PID + timestamp to prevent same-millisecond
 * collisions, enforces POSIX file permissions before rename, and cleans up temp files on error.
 */
export function atomicWriteTextFile(
  filePath: string,
  content: string,
  options: AtomicWriteOptions = {},
): void {
  const { mode, dirMode, platform = process.platform } = options
  mkdirSync(dirname(filePath), {
    recursive: true,
    ...(dirMode !== undefined ? { mode: dirMode } : {}),
  })
  atomicTempSeq = (atomicTempSeq + 1) % 1_000_000
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${atomicTempSeq}`
  try {
    writeFileSync(tmpPath, content, {
      encoding: 'utf8',
      ...(mode !== undefined ? { mode } : {}),
    })
    if (mode !== undefined && platform !== 'win32') {
      try {
        chmodSync(tmpPath, mode)
      } catch {
        // Best-effort on non-POSIX or restricted filesystems.
      }
    }
    renameSync(tmpPath, filePath)
  } catch (err) {
    try {
      unlinkSync(tmpPath)
    } catch {
      // Ignore cleanup errors if temp file was never created or already moved.
    }
    throw err
  }
}

/**
 * Convenience helper for private user/state files (`0o700` parent dir, `0o600` file mode).
 */
export function atomicWritePrivateFile(
  filePath: string,
  content: string,
  mode = 0o600,
): void {
  atomicWriteTextFile(filePath, content, { mode, dirMode: 0o700 })
}
