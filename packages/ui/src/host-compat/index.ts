import {
  filterModelDirectoryState,
  getRuntimeTargetsSnapshot,
  installSessionModelFilter,
  updateSessionFilterRuntimes,
  type DshModelCatalogFailure,
  type DshModelDirectoryState,
  type DshModelEntry,
  type DshModelProviderGroup,
  type DshModelReasoning,
} from './session-model-filter.js'
import {
  installSessionTitleRetention,
  type SessionListEntryLike,
  type SessionListProjectionStateLike,
  type SessionListSnapshotLike,
  type SessionListStoreLike,
  type SessionTitleRetentionScope,
} from './session-title-retention.js'
import {
  installPluginsSidebarOrderCompat,
  installScheduleLocaleCompat,
  patchScheduleLocaleDicts,
  PLUGINS_SIDEBAR_ORDER,
  repositionPluginsSidebarEntry,
  type DshHostCompatContextLike,
  type DshLocaleServiceLike,
} from './slot-and-locale-compat.js'
import {
  installWorkspaceStreamGuard,
  type ConnectionGenerationLike,
  type WorkspaceFollowFrameLike,
  type WorkspaceFollowSinkLike,
  type WorkspaceRemoteLike,
  type WorkspaceSnapshotLike,
  type WorkspaceStreamGuardOptions,
  type WorkspaceStreamGuardScope,
} from './workspace-stream-guard.js'

export {
  filterModelDirectoryState,
  getRuntimeTargetsSnapshot,
  installPluginsSidebarOrderCompat,
  installScheduleLocaleCompat,
  installSessionModelFilter,
  installSessionTitleRetention,
  installWorkspaceStreamGuard,
  patchScheduleLocaleDicts,
  PLUGINS_SIDEBAR_ORDER,
  repositionPluginsSidebarEntry,
  updateSessionFilterRuntimes,
  type ConnectionGenerationLike,
  type DshHostCompatContextLike,
  type DshLocaleServiceLike,
  type DshModelCatalogFailure,
  type DshModelDirectoryState,
  type DshModelEntry,
  type DshModelProviderGroup,
  type DshModelReasoning,
  type SessionListEntryLike,
  type SessionListProjectionStateLike,
  type SessionListSnapshotLike,
  type SessionListStoreLike,
  type SessionTitleRetentionScope,
  type WorkspaceFollowFrameLike,
  type WorkspaceFollowSinkLike,
  type WorkspaceRemoteLike,
  type WorkspaceSnapshotLike,
  type WorkspaceStreamGuardOptions,
  type WorkspaceStreamGuardScope,
}

/**
 * Single isolated boundary registering all DSH Host client compatibility adapters
 * (`modelDirectories` scoping, `sessions.list` reconnect title retention, `workspace/follow`
 * stream recovery, `schedule.manager` locale rename, and `plugins` sidebar slot ordering).
 */
export function installDshHostCompat(ctx: DshHostCompatContextLike): void {
  ctx.inject?.(['modelDirectories', 'sessions'], (scope) => {
    try {
      installSessionModelFilter(scope)
    } catch {
      // Degrade gracefully if DSH host modelDirectories contract changes.
    }
  })

  ctx.inject?.(['sessions'], (scope: SessionTitleRetentionScope) => {
    try {
      installSessionTitleRetention(scope)
    } catch {
      // Degrade gracefully if DSH host sessions.list store contract changes.
    }
  })

  ctx.inject?.(
    ['connection', 'remote', 'remote.workspace', 'workspaces'],
    (scope: WorkspaceStreamGuardScope) => {
      try {
        installWorkspaceStreamGuard(scope)
      } catch {
        // Degrade gracefully if DSH host workspace stream contract changes.
      }
    },
  )

  installScheduleLocaleCompat(ctx)
  installPluginsSidebarOrderCompat(ctx)
}
