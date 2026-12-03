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
const SHELL_HOOK_MARKER = '# workmate-identity-shell-hook'
export const IDENTITY_SHIMS_DIRNAME = 'identity-shims'
export const IDENTITY_SHELL_DIRNAME = 'identity-shell'

export function resolveIdentityShimsDir(dataDir: string): string {
  return join(dataDir, IDENTITY_SHIMS_DIRNAME)
}

export function resolveIdentityShellDir(dataDir: string): string {
  return join(dataDir, IDENTITY_SHELL_DIRNAME)
}

export function resolveIdentityZshHookDir(dataDir: string): string {
  return join(dataDir, IDENTITY_SHELL_DIRNAME, 'zsh')
}

export function resolveIdentityBashHookFile(dataDir: string): string {
  return join(dataDir, IDENTITY_SHELL_DIRNAME, 'bash-env.sh')
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function buildZshStartupHookContent(options: {
  readonly rcFileName: '.zshenv' | '.zprofile' | '.zshrc' | '.zlogin'
  readonly shimsDir: string
  readonly binDir: string
}): string {
  const quotedShims = shellSingleQuote(options.shimsDir)
  const quotedBin = shellSingleQuote(options.binDir)
  return [
    SHELL_HOOK_MARKER,
    '_wm_hook_dir="${ZDOTDIR:-}"',
    '_wm_orig_dir="${WORKMATE_ORIG_ZDOTDIR:-${WORKMATE_HOST_HOME:-$HOME}}"',
    `if [[ -n "$_wm_orig_dir" && "$_wm_orig_dir" != "$_wm_hook_dir" && -f "$_wm_orig_dir/${options.rcFileName}" ]]; then`,
    '  if [[ -n "${WORKMATE_ORIG_ZDOTDIR:-}" ]]; then',
    '    ZDOTDIR="$WORKMATE_ORIG_ZDOTDIR"',
    '  else',
    '    unset ZDOTDIR',
    '  fi',
    `  source "$_wm_orig_dir/${options.rcFileName}"`,
    '  [[ -n "$_wm_hook_dir" ]] && export ZDOTDIR="$_wm_hook_dir"',
    'fi',
    '_wm_bin="${WORKMATE_BIN_DIR:-}"',
    `[[ -n "$_wm_bin" ]] || _wm_bin=${quotedBin}`,
    '_wm_shims="${WORKMATE_IDENTITY_SHIMS_DIR:-}"',
    `[[ -n "$_wm_shims" ]] || _wm_shims=${quotedShims}`,
    'if [[ -n "$_wm_bin" && -d "$_wm_bin" ]]; then',
    '  path=("$_wm_bin" ${path:#"$_wm_bin"})',
    'fi',
    'if [[ -z "${WORKMATE_IDENTITY_BYPASS_SHIMS:-}" && -n "$_wm_shims" && -d "$_wm_shims" ]]; then',
    '  path=("$_wm_shims" ${path:#"$_wm_shims"})',
    'fi',
    'export PATH',
    'unset _wm_hook_dir _wm_orig_dir _wm_bin _wm_shims',
    '',
  ].join('\n')
}

function buildZshLogoutHookContent(): string {
  return [
    SHELL_HOOK_MARKER,
    '_wm_hook_dir="${ZDOTDIR:-}"',
    '_wm_orig_dir="${WORKMATE_ORIG_ZDOTDIR:-${WORKMATE_HOST_HOME:-$HOME}}"',
    'if [[ -n "$_wm_orig_dir" && "$_wm_orig_dir" != "$_wm_hook_dir" && -f "$_wm_orig_dir/.zlogout" ]]; then',
    '  if [[ -n "${WORKMATE_ORIG_ZDOTDIR:-}" ]]; then',
    '    ZDOTDIR="$WORKMATE_ORIG_ZDOTDIR"',
    '  else',
    '    unset ZDOTDIR',
    '  fi',
    '  source "$_wm_orig_dir/.zlogout"',
    '  [[ -n "$_wm_hook_dir" ]] && export ZDOTDIR="$_wm_hook_dir"',
    'fi',
    'unset _wm_hook_dir _wm_orig_dir',
    '',
  ].join('\n')
}

function buildBashEnvHookContent(options: {
  readonly bashHookFile: string
  readonly shimsDir: string
  readonly binDir: string
}): string {
  const quotedSelf = shellSingleQuote(options.bashHookFile)
  const quotedShims = shellSingleQuote(options.shimsDir)
  const quotedBin = shellSingleQuote(options.binDir)
  return [
    SHELL_HOOK_MARKER,
    `_wm_self=${quotedSelf}`,
    'if [[ -n "${WORKMATE_ORIG_BASH_ENV:-}" && "$WORKMATE_ORIG_BASH_ENV" != "$_wm_self" && -f "$WORKMATE_ORIG_BASH_ENV" ]]; then',
    '  source "$WORKMATE_ORIG_BASH_ENV"',
    'fi',
    '_wm_prepend_dir() {',
    '  local _wm_dir="$1"',
    '  [[ -n "$_wm_dir" && -d "$_wm_dir" ]] || return 0',
    '  local _wm_rest="${PATH:-}" _wm_seg="" _wm_new=""',
    '  while [[ -n "$_wm_rest" ]]; do',
    '    if [[ "$_wm_rest" == *:* ]]; then',
    '      _wm_seg="${_wm_rest%%:*}"',
    '      _wm_rest="${_wm_rest#*:}"',
    '    else',
    '      _wm_seg="$_wm_rest"',
    '      _wm_rest=""',
    '    fi',
    '    if [[ -n "$_wm_seg" && "$_wm_seg" != "$_wm_dir" ]]; then',
    '      _wm_new="${_wm_new:+$_wm_new:}$_wm_seg"',
    '    fi',
    '  done',
    '  export PATH="$_wm_dir${_wm_new:+:$_wm_new}"',
    '}',
    '_wm_bin="${WORKMATE_BIN_DIR:-}"',
    `[[ -n "$_wm_bin" ]] || _wm_bin=${quotedBin}`,
    '_wm_shims="${WORKMATE_IDENTITY_SHIMS_DIR:-}"',
    `[[ -n "$_wm_shims" ]] || _wm_shims=${quotedShims}`,
    '_wm_prepend_dir "$_wm_bin"',
    'if [[ -z "${WORKMATE_IDENTITY_BYPASS_SHIMS:-}" ]]; then',
    '  _wm_prepend_dir "$_wm_shims"',
    'fi',
    'unset -f _wm_prepend_dir 2>/dev/null || true',
    'unset _wm_self _wm_bin _wm_shims',
    '',
  ].join('\n')
}

function writeHookFileIfChanged(filePath: string, content: string): void {
  if (existsSync(filePath) && readFileSync(filePath, 'utf8') === content) return
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`
  writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o644 })
  try {
    chmodSync(tmpPath, 0o644)
  } catch {
    // Ignore chmod error on unsupported filesystems.
  }
  renameSync(tmpPath, filePath)
}

/**
 * Materialize POSIX zsh (`ZDOTDIR`) and bash (`BASH_ENV`) shell hooks under
 * `<dataDir>/identity-shell/` so login/interactive subshells (e.g. macOS `zsh -lc`
 * running `/etc/zprofile` `path_helper` or `~/.zprofile`/`~/.zshrc` PATH overrides)
 * preserve user dotfiles while keeping `identity-shims` at the front of `PATH`.
 */
export function syncIdentityShellHooks(
  dataDir: string,
  platform: NodeJS.Platform = process.platform,
): { readonly zshHookDir: string; readonly bashHookFile: string } {
  const zshHookDir = resolveIdentityZshHookDir(dataDir)
  const bashHookFile = resolveIdentityBashHookFile(dataDir)
  if (platform === 'win32') {
    return { zshHookDir, bashHookFile }
  }
  const shimsDir = resolveIdentityShimsDir(dataDir)
  const binDir = join(dataDir, 'bin')
  mkdirSync(zshHookDir, { recursive: true, mode: 0o755 })

  const zshFiles: readonly ('.zshenv' | '.zprofile' | '.zshrc' | '.zlogin')[] = [
    '.zshenv',
    '.zprofile',
    '.zshrc',
    '.zlogin',
  ]
  for (const rcFileName of zshFiles) {
    writeHookFileIfChanged(
      join(zshHookDir, rcFileName),
      buildZshStartupHookContent({ rcFileName, shimsDir, binDir }),
    )
  }
  writeHookFileIfChanged(join(zshHookDir, '.zlogout'), buildZshLogoutHookContent())
  writeHookFileIfChanged(
    bashHookFile,
    buildBashEnvHookContent({ bashHookFile, shimsDir, binDir }),
  )
  return { zshHookDir, bashHookFile }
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

  // Always keep POSIX shell hooks synchronized (even while sandbox is disabled) so
  // runtimes spawned before `identity enable` immediately pick up shims on toggle.
  syncIdentityShellHooks(options.dataDir, platform)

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
