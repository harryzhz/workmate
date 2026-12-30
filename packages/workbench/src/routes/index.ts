import { agentRoutes } from './agent.js'
import { approvalRoutes } from './approvals.js'
import { questionRoutes } from './questions.js'
import { authRoutes } from './auth.js'
import { automationRoutes } from './automation.js'
import { botRoutes } from './bots.js'
import { collabTeamRoutes } from './collab-teams.js'
import { groupRoutes } from './groups.js'
import { identityRoutes } from './identity.js'
import { memoryRoutes } from './memory.js'
import { opsRoutes } from './ops.js'
import { peerRoutes } from './peer.js'
import { LarkDeclarativeRouter, type LarkRouteDefinition } from './router.js'
import { runtimeAndFsRoutes } from './runtime-and-fs.js'
import { sessionRoutes } from './sessions.js'
import { taskRoutes } from './tasks.js'
import { topicRoutes } from './topics.js'

export {
  evaluateAdminCliAccess,
  isPrivilegedConsoleCaller,
  isProtectedAdminApprovalTool,
  requireDestructiveAdminCliApproval,
  resolveAdminCliBootstrapApproval,
  resolveAdminCliBotPrivilegeApproval,
  resolveAdminCliIdentityPluginConfigPatchApproval,
  resolveAdminCliIdentityPluginUpsertApproval,
  type AdminCliAccessOutcome,
  type AdminCliErrorCode,
  type AdminCliPrincipal,
  type DestructiveApprovalDescriptor,
  type EvaluateAdminCliAccessOptions,
} from './admin-cli-guard.js'
export {
  DEFAULT_MAX_BODY_BYTES,
  LarkDeclarativeRouter,
  UPLOAD_MAX_BODY_BYTES,
  bodyRecord,
  evaluateRoutePolicy,
  normalizeApiRouteLabel,
  ok,
  resolveCallerAuth,
  type HttpMethod,
  type LarkRouteContext,
  type LarkRouteDefinition,
  type ResolvedCallerAuth,
  type RouteAuthPolicy,
} from './router.js'

export const ALL_LARK_ROUTES: readonly LarkRouteDefinition[] = [
  ...opsRoutes,
  ...approvalRoutes,
  ...questionRoutes,
  ...peerRoutes,
  ...collabTeamRoutes,
  ...agentRoutes,
  ...identityRoutes,
  ...authRoutes,
  ...memoryRoutes,
  ...botRoutes,
  ...groupRoutes,
  ...sessionRoutes,
  ...topicRoutes,
  ...taskRoutes,
  ...automationRoutes,
  ...runtimeAndFsRoutes,
]

export const LARK_API_ROUTER = new LarkDeclarativeRouter(ALL_LARK_ROUTES)
