import { SessionIdentityError } from '../agent-tool-facade.js'
import {
  IDENTITY_AUDIT_OUTCOMES,
  type IdentityAuditOutcome,
  type IdentitySandboxConfig,
  type MemberIdentityStatus,
} from '../identity/types.js'
import { bodyRecord, ok, type LarkRouteDefinition } from './router.js'

function parseAuditOutcome(raw: string | null): IdentityAuditOutcome | undefined {
  if (!raw) return undefined
  return (IDENTITY_AUDIT_OUTCOMES as readonly string[]).includes(raw)
    ? (raw as IdentityAuditOutcome)
    : undefined
}

export const identityRoutes: readonly LarkRouteDefinition[] = [
  {
    method: 'POST',
    pattern: '/agent/identity/resolve',
    policy: 'owner_or_cli',
    handler: async ({ manager, request, auth }) => {
      const body = bodyRecord(request.body)
      const toolName = typeof body.toolName === 'string' ? body.toolName.trim() : ''
      if (!toolName) {
        return ok({ ok: false, allowed: false, error: 'toolName is required' }, 400)
      }
      const headerSessionId = request.sessionId?.trim() || undefined
      const bodySessionId =
        typeof body.sessionId === 'string' ? body.sessionId.trim() || undefined : undefined
      const extSessionId = request.externalSessionId?.trim() || undefined

      // Reject cross-session spoofing when CLI carries an explicit session header.
      if (
        auth.isCliAuthenticated &&
        headerSessionId &&
        bodySessionId &&
        headerSessionId !== bodySessionId
      ) {
        return ok(
          {
            ok: false,
            allowed: false,
            code: 'session_identity_mismatch',
            message: '禁止跨会话请求成员身份凭证',
          },
          403,
        )
      }

      const rawSessionId = headerSessionId ?? bodySessionId
      try {
        const result = await manager.identity.resolveForExecution({
          toolName,
          ...(rawSessionId ? { sessionId: rawSessionId } : {}),
          ...(extSessionId ? { externalSessionId: extSessionId } : {}),
          isHostOperator: auth.isHostOperator || auth.isOwnerWebSession,
          ...(request.signal ? { signal: request.signal } : {}),
        })
        const status = result.allowed
          ? 200
          : result.code === 'session_identity_mismatch'
            ? 409
            : result.code === 'auth_required'
              ? 401
              : 403
        return ok({ ok: result.allowed, ...result }, status)
      } catch (err) {
        const status = err instanceof SessionIdentityError ? err.status : 400
        return ok(
          {
            ok: false,
            allowed: false,
            error: err instanceof Error ? err.message : String(err),
          },
          status,
        )
      }
    },
  },
  {
    method: 'GET',
    pattern: '/agent/identity/me',
    policy: 'owner_or_cli',
    handler: ({ manager, request }) => {
      const config = manager.identity.getConfig()
      const identity = manager.resolveCliSessionIdentity(
        request.sessionId,
        request.externalSessionId,
      )
      const turn = identity.canonicalSessionId
        ? manager.inbound.getExecutingTurnContext(identity.canonicalSessionId)
        : undefined
      if (!turn) {
        return ok({
          ok: true,
          enabled: config.enabled,
          resolved: false,
          tools: config.tools.map((t) => ({ name: t.name, mode: t.mode, enabled: t.enabled })),
        })
      }
      const actor = manager.identity.resolveCanonicalMemberId({
        botId: turn.botId,
        ...(turn.originHumanUnionId || turn.senderUnionId
          ? { unionId: turn.originHumanUnionId ?? turn.senderUnionId }
          : {}),
        ...(turn.originHumanOpenId || turn.senderOpenId
          ? { openId: turn.originHumanOpenId ?? turn.senderOpenId }
          : {}),
        ...(turn.originHumanName || turn.senderName
          ? { displayName: turn.originHumanName ?? turn.senderName }
          : {}),
      })
      const member = actor.unionId ? manager.identity.getMemberView(actor.unionId) : undefined
      return ok({
        ok: true,
        enabled: config.enabled,
        resolved: Boolean(actor.unionId),
        ...(actor.unionId ? { unionId: actor.unionId } : {}),
        ...(member ? { member } : {}),
        tools: config.tools.map((t) => ({ name: t.name, mode: t.mode, enabled: t.enabled })),
      })
    },
  },
  {
    method: 'GET',
    pattern: '/identity/config',
    policy: 'console_admin',
    handler: ({ manager }) =>
      ok({
        ok: true,
        config: manager.identity.getConfig(),
        shimsDir: manager.identity.shimsDir,
        identitiesRoot: manager.identity.identitiesRoot,
      }),
  },
  {
    method: 'PUT',
    pattern: '/identity/config',
    policy: 'console_admin',
    handler: ({ manager, request }) => {
      const body = bodyRecord(request.body) as Partial<IdentitySandboxConfig>
      try {
        const result = manager.identity.updateConfig(body)
        return ok({ ok: true, ...result })
      } catch (err) {
        return ok({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400)
      }
    },
  },
  {
    method: 'POST',
    pattern: '/identity/tools',
    policy: 'console_admin',
    handler: ({ manager, request }) => {
      const body = bodyRecord(request.body)
      try {
        const result = manager.identity.upsertTool(body)
        return ok({ ok: true, ...result })
      } catch (err) {
        return ok({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400)
      }
    },
  },
  {
    method: 'DELETE',
    pattern: '/identity/tools/:toolName',
    policy: 'console_admin_destructive',
    destructiveApproval: ({ params }) => ({
      toolName: 'workmate_identity_tool_remove',
      reason: `删除成员身份沙箱工具配置 "${params.toolName ?? ''}"`,
    }),
    handler: ({ manager, params }) => {
      try {
        const result = manager.identity.removeTool(decodeURIComponent(params.toolName ?? ''))
        return ok({ ok: true, ...result })
      } catch (err) {
        return ok({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400)
      }
    },
  },
  {
    method: 'GET',
    pattern: '/identity/members',
    policy: 'console_admin',
    handler: ({ manager }) =>
      ok({
        ok: true,
        members: manager.identity.listMembers(),
      }),
  },
  {
    method: 'PUT',
    pattern: '/identity/members/:unionId',
    policy: 'console_admin',
    handler: ({ manager, params, request }) => {
      const unionId = decodeURIComponent(params.unionId ?? '').trim()
      if (!unionId) {
        return ok({ ok: false, error: 'unionId is required' }, 400)
      }
      const body = bodyRecord(request.body)
      const status: MemberIdentityStatus | undefined =
        body.status === 'active' || body.status === 'disabled' ? body.status : undefined
      try {
        const member = manager.identity.ensureMember({
          unionId,
          ...(typeof body.slug === 'string' && body.slug.trim() ? { slug: body.slug } : {}),
          ...(typeof body.displayName === 'string' ? { displayName: body.displayName } : {}),
          ...(typeof body.gitName === 'string' ? { gitName: body.gitName } : {}),
          ...(typeof body.gitEmail === 'string' ? { gitEmail: body.gitEmail } : {}),
          ...(Array.isArray(body.gitRules) ? { gitRules: body.gitRules as never } : {}),
          ...(status ? { status } : {}),
        })
        return ok({ ok: true, member })
      } catch (err) {
        return ok({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400)
      }
    },
  },
  {
    method: 'PUT',
    pattern: '/identity/members/:unionId/git-rules',
    policy: 'console_admin',
    handler: ({ manager, params, request }) => {
      const unionIdOrSlug = decodeURIComponent(params.unionId ?? '').trim()
      if (!unionIdOrSlug) {
        return ok({ ok: false, error: 'unionId or slug is required' }, 400)
      }
      try {
        const result = manager.identity.upsertMemberGitRule(unionIdOrSlug, bodyRecord(request.body))
        return ok({ ok: true, ...result })
      } catch (err) {
        return ok({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400)
      }
    },
  },
  {
    method: 'DELETE',
    pattern: '/identity/members/:unionId/git-rules/:ruleId',
    policy: 'console_admin',
    handler: ({ manager, params }) => {
      const unionIdOrSlug = decodeURIComponent(params.unionId ?? '').trim()
      const ruleId = decodeURIComponent(params.ruleId ?? '').trim()
      if (!unionIdOrSlug || !ruleId) {
        return ok({ ok: false, error: 'unionId and ruleId are required' }, 400)
      }
      try {
        const result = manager.identity.removeMemberGitRule(unionIdOrSlug, ruleId)
        return ok({ ok: true, ...result })
      } catch (err) {
        return ok({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400)
      }
    },
  },
  {
    method: 'POST',
    pattern: '/identity/members/:unionId/reset',
    policy: 'console_admin_destructive',
    destructiveApproval: ({ params, request }) => {
      const body = bodyRecord(request.body)
      const toolName = typeof body.toolName === 'string' && body.toolName.trim() ? body.toolName.trim() : '*'
      return {
        toolName: 'workmate_identity_member_reset',
        reason: `清空成员 "${params.unionId ?? ''}" 的沙箱凭证（tool=${toolName}）`,
      }
    },
    handler: ({ manager, params, request }) => {
      const unionIdOrSlug = decodeURIComponent(params.unionId ?? '').trim()
      const body = bodyRecord(request.body)
      const toolName =
        typeof body.toolName === 'string' ? body.toolName.trim() || undefined : undefined
      try {
        const result = manager.identity.resetMember(unionIdOrSlug, toolName)
        return ok({ ok: true, ...result })
      } catch (err) {
        return ok({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400)
      }
    },
  },
  {
    method: 'POST',
    pattern: '/identity/members/:unionId/auth/begin',
    policy: 'console_admin',
    handler: async ({ manager, params, request }) => {
      const unionIdOrSlug = decodeURIComponent(params.unionId ?? '').trim()
      const body = bodyRecord(request.body)
      const toolName = typeof body.toolName === 'string' ? body.toolName.trim() : ''
      const isBatch = body.all === true || !toolName || toolName.toLowerCase() === 'all'
      try {
        if (isBatch) {
          const result = await manager.identity.beginAuthAll({
            unionIdOrSlug,
            ...(typeof body.displayName === 'string' ? { displayName: body.displayName } : {}),
            ...(typeof body.botId === 'string' && body.botId.trim()
              ? { botId: body.botId.trim() }
              : {}),
            ...(body.force === true ? { force: true } : {}),
            ...(request.signal ? { signal: request.signal } : {}),
          })
          return ok(result)
        }
        const result = await manager.identity.beginAuth({
          unionIdOrSlug,
          toolName,
          ...(typeof body.displayName === 'string' ? { displayName: body.displayName } : {}),
          ...(typeof body.botId === 'string' && body.botId.trim()
            ? { botId: body.botId.trim() }
            : {}),
          ...(request.signal ? { signal: request.signal } : {}),
        })
        return ok(result)
      } catch (err) {
        return ok({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400)
      }
    },
  },
  {
    method: 'POST',
    pattern: '/identity/members/:unionId/auth/complete',
    policy: 'console_admin',
    handler: async ({ manager, params, request }) => {
      const unionIdOrSlug = decodeURIComponent(params.unionId ?? '').trim()
      const body = bodyRecord(request.body)
      const toolName = typeof body.toolName === 'string' ? body.toolName.trim() : ''
      const isBatch = body.all === true || !toolName || toolName.toLowerCase() === 'all'
      try {
        if (isBatch) {
          const result = await manager.identity.completeAuthAll({
            unionIdOrSlug,
            ...(request.signal ? { signal: request.signal } : {}),
          })
          return ok(result, result.ok ? 200 : 400)
        }
        const result = await manager.identity.completeAuth({
          unionIdOrSlug,
          toolName,
          ...(typeof body.token === 'string' && body.token.trim() ? { token: body.token } : {}),
          ...(request.signal ? { signal: request.signal } : {}),
        })
        return ok(result, result.ok ? 200 : 400)
      } catch (err) {
        return ok({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400)
      }
    },
  },
  {
    method: 'POST',
    pattern: '/identity/members/:unionId/auth/verify',
    policy: 'console_admin',
    handler: async ({ manager, params, request }) => {
      const unionIdOrSlug = decodeURIComponent(params.unionId ?? '').trim()
      const body = bodyRecord(request.body)
      const toolName = typeof body.toolName === 'string' ? body.toolName.trim() : ''
      const isBatch = body.all === true || !toolName || toolName.toLowerCase() === 'all'
      try {
        if (isBatch) {
          const result = await manager.identity.verifyAuthAll({
            unionIdOrSlug,
            ...(request.signal ? { signal: request.signal } : {}),
          })
          return ok(result)
        }
        const result = await manager.identity.verifyAuth({
          unionIdOrSlug,
          toolName,
          ...(request.signal ? { signal: request.signal } : {}),
        })
        return ok(result)
      } catch (err) {
        return ok({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400)
      }
    },
  },
  {
    method: 'POST',
    pattern: '/identity/members/:unionId/auth/grant',
    policy: 'console_admin',
    handler: ({ manager, params, request }) => {
      const unionIdOrSlug = decodeURIComponent(params.unionId ?? '').trim()
      const body = bodyRecord(request.body)
      const toolName = typeof body.toolName === 'string' ? body.toolName.trim() : ''
      if (!toolName) return ok({ ok: false, error: 'toolName is required' }, 400)
      try {
        const grant = manager.identity.markGrantAuthorized({
          unionIdOrSlug,
          toolName,
          ...(typeof body.accountLabel === 'string' ? { accountLabel: body.accountLabel } : {}),
        })
        return ok({ ok: true, grant })
      } catch (err) {
        return ok({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400)
      }
    },
  },
  {
    method: 'GET',
    pattern: '/identity/audit',
    policy: 'ops_read',
    handler: ({ manager, url }) => {
      const unionId = url.searchParams.get('unionId')?.trim() || undefined
      const toolName = url.searchParams.get('toolName')?.trim() || undefined
      const outcome = parseAuditOutcome(url.searchParams.get('outcome'))
      const limitRaw = Number(url.searchParams.get('limit'))
      const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : 50
      return ok({
        ok: true,
        events: manager.identity.listAuditEvents({
          ...(unionId ? { unionId } : {}),
          ...(toolName ? { toolName } : {}),
          ...(outcome ? { outcome } : {}),
          limit,
        }),
      })
    },
  },
]
