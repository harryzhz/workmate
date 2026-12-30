import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import type { ExternalRuntimeProfile } from '../../types.js'
import { findRunnableBinary, type ExternalRuntimeSpec } from '../config.js'
import { resolveRuntimeLaunchPlan } from '../profile-resolver.js'
import { expandUserPath } from '../profile-store.js'

/** Follow symlinks and detect both replacement and in-place edits without reading credentials. */
export function quotaFileVersions(paths: readonly string[]): string {
  return paths.map(path => {
    const info = statSync(path, { throwIfNoEntry: false, bigint: true })
    return info ? `${info.dev}:${info.ino}:${info.ctimeNs}` : '-'
  }).join('|')
}

/** Only an opaque digest of the launch context may be retained by the quota service. */
export function quotaLaunchVersion(
  spec: ExternalRuntimeSpec,
  profile: ExternalRuntimeProfile | undefined,
  files: (env: NodeJS.ProcessEnv) => readonly string[],
  command?: string,
): string | undefined {
  try {
    const plan = resolveRuntimeLaunchPlan(spec, profile)
    const cliBin = findRunnableBinary(command ?? plan.command, plan.env)
    if (!cliBin) return undefined
    const paths = [cliBin, ...files(plan.env)]
    if (profile?.configFile) paths.push(expandUserPath(profile.configFile))
    return createHash('sha256')
      .update(JSON.stringify([process.cwd(), profile, plan, paths, quotaFileVersions(paths)]))
      .digest('hex')
  } catch {
    // A missing profile or unreadable credential source cannot authorize reuse.
    return undefined
  }
}
