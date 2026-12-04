import type { IdentityToolConfig } from './types.js'

/**
 * Strict allowlist detector for pure local read-only `git` invocations.
 *
 * Used strictly as a zero-credential fallback when no human/creator/admin
 * member identity is available (e.g. external runtime workspace probes before
 * a session ID is bound, or read-only status/log inspection on an unconfigured
 * automation turn). Any network, write, or config/command-injection argument
 * returns `false` so execution remains fail-closed.
 */

const GLOBAL_NO_VALUE_FLAGS = new Set([
  '--no-pager',
  '-P',
  '-p',
  '--paginate',
  '--no-replace-objects',
  '--bare',
  '--literal-pathspecs',
  '--glob-pathspecs',
  '--noglob-pathspecs',
  '--icase-pathspecs',
  '--no-optional-locks',
])

const GLOBAL_VALUE_FLAGS = new Set(['-C', '--git-dir', '--work-tree', '--namespace'])

const GLOBAL_VALUE_PREFIXES = ['--git-dir=', '--work-tree=', '--namespace=']

const GLOBAL_INFO_FLAGS = new Set(['--version', '-v', '--help', '-h'])

const UNCONDITIONAL_READONLY_SUBCOMMANDS = new Set([
  'status',
  'rev-parse',
  'rev-list',
  'log',
  'show',
  'diff',
  'diff-index',
  'diff-files',
  'diff-tree',
  'describe',
  'shortlog',
  'blame',
  'annotate',
  'grep',
  'ls-files',
  'ls-tree',
  'cat-file',
  'check-ignore',
  'check-attr',
  'merge-base',
  'for-each-ref',
  'show-ref',
  'name-rev',
  'count-objects',
  'version',
  'var',
  'whatchanged',
  'cherry',
  'range-diff',
])

const FORBIDDEN_READONLY_SUBCOMMAND_FLAGS = new Set([
  '--output',
  '--ext-diff',
  '--textconv',
])

const BRANCH_MUTATING_FLAGS = new Set([
  '-d',
  '-D',
  '--delete',
  '-m',
  '-M',
  '--move',
  '-c',
  '-C',
  '--copy',
  '-f',
  '--force',
  '-u',
  '--set-upstream',
  '--set-upstream-to',
  '--unset-upstream',
  '--edit-description',
  '--create-reflog',
  '-t',
  '--track',
  '--no-track',
])

const BRANCH_QUERY_FLAGS = new Set([
  '-l',
  '--list',
  '--show-current',
  '--contains',
  '--no-contains',
  '--merged',
  '--no-merged',
  '-a',
  '--all',
  '-r',
  '--remotes',
  '-v',
  '-vv',
  '--verbose',
  '--format',
])

const TAG_MUTATING_FLAGS = new Set([
  '-a',
  '--annotate',
  '-s',
  '--sign',
  '-u',
  '--local-user',
  '-d',
  '--delete',
  '-f',
  '--force',
  '-m',
  '--message',
  '-F',
  '--file',
  '--create-reflog',
])

const TAG_QUERY_FLAGS = new Set(['-l', '--list', '-v', '--verify', '--contains', '--no-contains', '--merged', '--no-merged'])

const CONFIG_READ_FLAGS = new Set(['--get', '--get-all', '--get-regexp', '--get-urlmatch', '--list', '-l'])
const CONFIG_MUTATING_FLAGS = new Set([
  '--unset',
  '--unset-all',
  '--replace-all',
  '--add',
  '--remove-section',
  '--rename-section',
  '--edit',
  '-e',
  '--file',
  '-f',
])

function hasOutputFileFlag(subArgs: readonly string[]): boolean {
  for (const arg of subArgs) {
    if (
      FORBIDDEN_READONLY_SUBCOMMAND_FLAGS.has(arg) ||
      arg.startsWith('--output=')
    ) {
      return true
    }
  }
  return false
}

function isReadOnlyBranchArgs(subArgs: readonly string[]): boolean {
  let hasQueryFlag = false
  let positionalCount = 0
  let afterDoubleDash = false
  for (const arg of subArgs) {
    if (!afterDoubleDash && arg === '--') {
      afterDoubleDash = true
      continue
    }
    if (!afterDoubleDash && arg.startsWith('-')) {
      const flagName = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg
      if (BRANCH_MUTATING_FLAGS.has(flagName)) return false
      if (BRANCH_QUERY_FLAGS.has(flagName)) hasQueryFlag = true
      continue
    }
    positionalCount += 1
  }
  return positionalCount === 0 || hasQueryFlag
}

function isReadOnlyTagArgs(subArgs: readonly string[]): boolean {
  let hasQueryFlag = false
  let positionalCount = 0
  let afterDoubleDash = false
  for (const arg of subArgs) {
    if (!afterDoubleDash && arg === '--') {
      afterDoubleDash = true
      continue
    }
    if (!afterDoubleDash && arg.startsWith('-')) {
      const flagName = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg
      if (TAG_MUTATING_FLAGS.has(flagName)) return false
      if (TAG_QUERY_FLAGS.has(flagName)) hasQueryFlag = true
      continue
    }
    positionalCount += 1
  }
  return positionalCount === 0 || hasQueryFlag
}

function isReadOnlyRemoteArgs(subArgs: readonly string[]): boolean {
  if (subArgs.length === 0) return true
  const first = subArgs[0]!
  if (first === '-v' || first === '--verbose') {
    return subArgs.length === 1
  }
  if (first === 'get-url') return true
  if (first === 'show') {
    // `git remote show <name>` contacts the remote unless `-n` is passed.
    return subArgs.includes('-n')
  }
  return false
}

function isReadOnlyConfigArgs(subArgs: readonly string[]): boolean {
  let hasReadFlag = false
  for (const arg of subArgs) {
    if (!arg.startsWith('-')) continue
    const flagName = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg
    if (CONFIG_MUTATING_FLAGS.has(flagName)) return false
    if (CONFIG_READ_FLAGS.has(flagName)) hasReadFlag = true
  }
  return hasReadFlag
}

function isReadOnlySymbolicRefArgs(subArgs: readonly string[]): boolean {
  let positionalCount = 0
  let afterDoubleDash = false
  for (const arg of subArgs) {
    if (!afterDoubleDash && arg === '--') {
      afterDoubleDash = true
      continue
    }
    if (!afterDoubleDash && arg.startsWith('-')) {
      const flagName = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg
      if (flagName === '-d' || flagName === '--delete' || flagName === '-m') return false
      continue
    }
    positionalCount += 1
  }
  // 1 positional arg reads the ref; 2 positional args writes/updates the ref.
  return positionalCount <= 1
}

export function isSafeLocalReadOnlyGitArgs(args: readonly string[] | undefined): boolean {
  if (!Array.isArray(args) || args.length === 0) return false

  let idx = 0
  while (idx < args.length) {
    const token = args[idx]!
    if (!token.startsWith('-')) break

    if (GLOBAL_INFO_FLAGS.has(token)) {
      return idx === args.length - 1
    }
    if (GLOBAL_NO_VALUE_FLAGS.has(token)) {
      idx += 1
      continue
    }
    if (GLOBAL_VALUE_FLAGS.has(token)) {
      if (idx + 1 >= args.length) return false
      idx += 2
      continue
    }
    if (GLOBAL_VALUE_PREFIXES.some((prefix) => token.startsWith(prefix))) {
      idx += 1
      continue
    }
    // Reject `-c`, `--config-env`, `--exec-path`, and any unknown global option.
    return false
  }

  if (idx >= args.length) return false
  const subcommand = args[idx]!
  const subArgs = args.slice(idx + 1)

  if (UNCONDITIONAL_READONLY_SUBCOMMANDS.has(subcommand)) {
    return !hasOutputFileFlag(subArgs)
  }
  if (subcommand === 'branch') return isReadOnlyBranchArgs(subArgs)
  if (subcommand === 'tag') return isReadOnlyTagArgs(subArgs)
  if (subcommand === 'remote') return isReadOnlyRemoteArgs(subArgs)
  if (subcommand === 'config') return isReadOnlyConfigArgs(subArgs)
  if (subcommand === 'symbolic-ref') return isReadOnlySymbolicRefArgs(subArgs)
  if (subcommand === 'worktree') return subArgs[0] === 'list'
  if (subcommand === 'stash') return subArgs[0] === 'list' || subArgs[0] === 'show'

  return false
}

export interface ZeroCredentialGitEnvDefaults {
  readonly envSet: Readonly<Record<string, string>>
  readonly envUnset: readonly string[]
}

/**
 * Shared zero-credential Git/SSH environment defaults that block macOS system
 * keychain (`GIT_CONFIG_NOSYSTEM=1`), host `~/.gitconfig`, host `~/.ssh` keys,
 * and `ssh-agent` (`SSH_AUTH_SOCK`).
 */
export function buildZeroCredentialGitEnvDefaults(): ZeroCredentialGitEnvDefaults {
  const nullDev = process.platform === 'win32' ? 'NUL' : '/dev/null'
  return {
    envSet: {
      GIT_CONFIG_GLOBAL: nullDev,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      GIT_SSH_COMMAND: `ssh -i ${nullDev} -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes`,
    },
    envUnset: [
      'SSH_AUTH_SOCK',
      'GIT_AUTHOR_NAME',
      'GIT_AUTHOR_EMAIL',
      'GIT_COMMITTER_NAME',
      'GIT_COMMITTER_EMAIL',
    ],
  }
}

/**
 * Builds a strict zero-credential Git environment that blocks macOS system
 * keychain (`GIT_CONFIG_NOSYSTEM=1`), host `~/.gitconfig`, and host SSH keys.
 */
export function buildZeroCredentialGitEnv(tool: IdentityToolConfig): {
  readonly envSet: Record<string, string>
  readonly envUnset: string[]
  readonly prependArgs: string[]
} {
  const defaults = buildZeroCredentialGitEnvDefaults()
  return {
    envSet: { ...defaults.envSet },
    envUnset: [...(tool.stripEnvKeys ?? []), ...defaults.envUnset],
    prependArgs: [...(tool.prependArgs ?? [])],
  }
}
