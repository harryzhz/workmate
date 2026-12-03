import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { resolveBundledAssetPaths } from '../cli-support.js'
import { validateToolName, type IdentitySandboxConfig } from './types.js'

const POSIX_SHIM_MARKER = '# workmate-identity-shim'
const WIN_SHIM_MARKER = 'REM workmate-identity-shim'
export const IDENTITY_SHIMS_DIRNAME = 'identity-shims'

export function resolveIdentityShimsDir(dataDir: string): string {
  return join(dataDir, IDENTITY_SHIMS_DIRNAME)
}

export interface BuildIdentityShimOptions {
  readonly toolName: string
  readonly endpointFile: string
  readonly cliEntry: string
  readonly shimsDir: string
  readonly execPath?: string
  readonly isElectron?: boolean
  readonly platform?: NodeJS.Platform
}

export function buildIdentityShimContent(options: BuildIdentityShimOptions): {
  readonly fileName: string
  readonly content: string
} {
  const safeTool = validateToolName(options.toolName)
  const execPath = options.execPath ?? process.execPath
  const isElectron = options.isElectron ?? 'electron' in process.versions
  const platform = options.platform ?? process.platform

  if (platform === 'win32') {
    const lines = [
      '@echo off',
      WIN_SHIM_MARKER,
      'setlocal',
      `if not defined WORKMATE_ENDPOINT_FILE set "WORKMATE_ENDPOINT_FILE=${options.endpointFile}"`,
      `set "WORKMATE_IDENTITY_SHIMS_DIR=${options.shimsDir}"`,
      ...(isElectron ? ['set "ELECTRON_RUN_AS_NODE=1"'] : []),
      `"${execPath}" "${options.cliEntry}" _identity-shim "${safeTool}" %*`,
      '',
    ]
    return { fileName: `${safeTool}.cmd`, content: lines.join('\r\n') }
  }

  const lines = [
    '#!/bin/sh',
    POSIX_SHIM_MARKER,
    'if [ -z "${WORKMATE_ENDPOINT_FILE:-}" ]; then',
    `  export WORKMATE_ENDPOINT_FILE="${options.endpointFile}"`,
    'fi',
    `export WORKMATE_IDENTITY_SHIMS_DIR="${options.shimsDir}"`,
    ...(isElectron ? ['export ELECTRON_RUN_AS_NODE=1'] : []),
    `exec "${execPath}" "${options.cliEntry}" _identity-shim "${safeTool}" "$@"`,
    '',
  ]
  return { fileName: safeTool, content: lines.join('\n') }
}

function isManagedShimFile(filePath: string): boolean {
  try {
    const head = readFileSync(filePath, 'utf8').slice(0, 256)
    return head.includes(POSIX_SHIM_MARKER) || head.includes(WIN_SHIM_MARKER)
  } catch {
    return false
  }
}

function atomicWriteShim(filePath: string, content: string, platform: NodeJS.Platform): void {
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`
  writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o755 })
  if (platform !== 'win32') {
    try {
      chmodSync(tmpPath, 0o755)
    } catch {
      // Ignore chmod error on unsupported filesystems.
    }
  }
  renameSync(tmpPath, filePath)
}

export interface SyncIdentityShimsOptions {
  readonly dataDir: string
  readonly endpointFile: string
  readonly config: IdentitySandboxConfig
  readonly cliEntry?: string
  readonly execPath?: string
  readonly isElectron?: boolean
  readonly platform?: NodeJS.Platform
  readonly logger?: { info?: (msg: string) => void; warn?: (msg: string) => void }
}

export interface SyncIdentityShimsReport {
  readonly shimsDir: string
  readonly installed: readonly string[]
  readonly removed: readonly string[]
}

/**
 * Synchronize `<dataDir>/identity-shims/` executables with `IdentitySandboxConfig`.
 * When disabled, removes all WorkMate-managed shims so external runtimes execute
 * host binaries directly with zero interception overhead.
 */
export function syncIdentityShims(options: SyncIdentityShimsOptions): SyncIdentityShimsReport {
  const shimsDir = resolveIdentityShimsDir(options.dataDir)
  const platform = options.platform ?? process.platform
  const installed: string[] = []
  const removed: string[] = []

  const desiredFiles = new Map<string, string>()
  if (options.config.enabled) {
    const cliEntry = options.cliEntry ?? resolveBundledAssetPaths().cliEntry
    if (!cliEntry) {
      options.logger?.warn?.(
        '[workmate] identity shims skipped: unable to locate bundled workmate.mjs CLI entry',
      )
      return { shimsDir, installed, removed }
    }
    mkdirSync(shimsDir, { recursive: true, mode: 0o755 })
    for (const tool of options.config.tools) {
      if (!tool.enabled) continue
      const safeName = validateToolName(tool.name)
      const built = buildIdentityShimContent({
        toolName: safeName,
        endpointFile: options.endpointFile,
        cliEntry,
        shimsDir,
        ...(options.execPath ? { execPath: options.execPath } : {}),
        ...(options.isElectron !== undefined ? { isElectron: options.isElectron } : {}),
        platform,
      })
      desiredFiles.set(built.fileName, built.content)
    }
  }

  if (existsSync(shimsDir)) {
    for (const existingName of readdirSync(shimsDir)) {
      if (desiredFiles.has(existingName)) continue
      const fullPath = join(shimsDir, existingName)
      if (!isManagedShimFile(fullPath)) continue
      try {
        unlinkSync(fullPath)
        removed.push(existingName)
      } catch (err) {
        options.logger?.warn?.(
          `[workmate] failed to remove stale identity shim ${existingName}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        )
      }
    }
  }

  for (const [fileName, content] of desiredFiles) {
    const targetPath = join(shimsDir, fileName)
    if (!existsSync(targetPath) || readFileSync(targetPath, 'utf8') !== content) {
      atomicWriteShim(targetPath, content, platform)
    }
    installed.push(fileName)
  }

  return { shimsDir, installed, removed }
}
