import { CollabMaxHopsSchema, listCollabTeamTemplates } from '@workmate/channel-lark'
import { SessionIdentityError } from '../agent-tool-facade.js'
import { assertExistingWorkingDirectory } from '../fs-browser.js'
import { PeerCollabError } from '../peer/collab-service.js'
import type { CreateCollabTeamInput, CreateCollabTeamMemberInput } from '../peer/team-builder.js'
import type { PendingPeerHandoffFile } from '../peer/types.js'
import {
  requireDestructiveAdminCliApproval,
  resolveAdminCliBotPrivilegeApproval,
} from './admin-cli-guard.js'
import {
  UPLOAD_MAX_BODY_BYTES,
  bodyRecord,
  ok,
  type LarkRouteDefinition,
} from './router.js'

function peerErrorResponse(err: unknown) {
  if (err instanceof PeerCollabError) {
    return ok(
      {
        ok: false,
        code: err.code,
        error: err.message,
        ...(err.partialAnswer ? { partialAnswer: err.partialAnswer } : {}),
        ...(err.softBrakeReason ? { softBrakeReason: err.softBrakeReason } : {}),
        ...(err.toolCalls !== undefined ? { toolCalls: err.toolCalls } : {}),
      },
      err.status,
    )
  }
  if (err instanceof SessionIdentityError) {
    return ok({ ok: false, code: err.code, error: err.message }, err.status)
  }
  return ok(
    { ok: false, error: err instanceof Error ? err.message : String(err) },
    400,
  )
}

export const peerRoutes: readonly LarkRouteDefinition[] = [
  {
    method: 'GET',
    pattern: '/collab-templates',
    policy: 'owner_or_cli',
    handler: ({ manager }) =>
      ok({
        ok: true,
        templates: manager.collabTeams?.listTemplates?.() ?? listCollabTeamTemplates(),
      }),
  },
  {
    method: 'POST',
    pattern: '/collab-teams/create',
    policy: 'console_admin',
    handler: async ({ manager, request, auth }) => {
      try {
        const body = bodyRecord(request.body)
        const rawMembers = Array.isArray(body.members) ? body.members : []
        const hasAutoCreateMember = rawMembers.some(
          (item) =>
            Boolean(item && typeof item === 'object') &&
            (item as { mode?: unknown }).mode !== 'existing',
        )
        if (auth.isAdminCliSession && auth.adminCli) {
          const approval = resolveAdminCliBotPrivilegeApproval(undefined, body, {
            createsNewBot: hasAutoCreateMember,
          })
          if (approval) {
            const denied = await requireDestructiveAdminCliApproval(
              manager,
              auth.adminCli,
              approval,
              request.signal,
            )
            if (denied) return denied
          }
        }
        const defaultWorkingDir =
          typeof body.defaultWorkingDir === 'string' ? body.defaultWorkingDir.trim() : ''
        if (defaultWorkingDir) {
          assertExistingWorkingDirectory(defaultWorkingDir, '协作小队共享工作目录')
        }
        const members: CreateCollabTeamMemberInput[] = rawMembers
          .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
          .map((m) => ({
            roleKey: typeof m.roleKey === 'string' ? m.roleKey : '',
            mode: m.mode === 'existing' ? 'existing' : 'auto_create',
            ...(typeof m.existingBotId === 'string' && m.existingBotId.trim()
              ? { existingBotId: m.existingBotId.trim() }
              : {}),
            name: typeof m.name === 'string' ? m.name : '',
            ...(typeof m.description === 'string' ? { description: m.description } : {}),
            ...(typeof m.roleName === 'string' ? { roleName: m.roleName } : {}),
            roleSummary: typeof m.roleSummary === 'string' ? m.roleSummary : '',
            ...(typeof m.systemPrompt === 'string' ? { systemPrompt: m.systemPrompt } : {}),
            ...(m.isCoordinator === true ? { isCoordinator: true } : {}),
            ...(m.applyRoleToExisting === true ? { applyRoleToExisting: true } : {}),
            ...(typeof m.agentPreset === 'string' && m.agentPreset.trim()
              ? { agentPreset: m.agentPreset.trim() }
              : {}),
            ...(typeof m.runtimeProfileId === 'string' && m.runtimeProfileId.trim()
              ? { runtimeProfileId: m.runtimeProfileId.trim() }
              : {}),
            ...(typeof m.model === 'string' && m.model.trim() ? { model: m.model.trim() } : {}),
            ...(typeof m.reasoningEffort === 'string' && m.reasoningEffort.trim()
              ? { reasoningEffort: m.reasoningEffort.trim() }
              : {}),
          }))

        const input: CreateCollabTeamInput = {
          ...(typeof body.templateId === 'string' && body.templateId.trim()
            ? { templateId: body.templateId.trim() }
            : {}),
          teamName: typeof body.teamName === 'string' ? body.teamName : '',
          ...(defaultWorkingDir ? { defaultWorkingDir } : {}),
          ...(typeof body.workspaceName === 'string' && body.workspaceName.trim()
            ? { workspaceName: body.workspaceName.trim() }
            : {}),
          ...(typeof body.agentPreset === 'string' && body.agentPreset.trim()
            ? { agentPreset: body.agentPreset.trim() }
            : {}),
          ...(typeof body.runtimeProfileId === 'string' && body.runtimeProfileId.trim()
            ? { runtimeProfileId: body.runtimeProfileId.trim() }
            : {}),
          ...(typeof body.model === 'string' && body.model.trim() ? { model: body.model.trim() } : {}),
          ...(typeof body.reasoningEffort === 'string' && body.reasoningEffort.trim()
            ? { reasoningEffort: body.reasoningEffort.trim() }
            : {}),
          ...(typeof body.adminCliControlEnabled === 'boolean'
            ? { adminCliControlEnabled: body.adminCliControlEnabled }
            : {}),
          ...('maxHops' in body ? { maxHops: CollabMaxHopsSchema.parse(body.maxHops) } : {}),
          ...(typeof body.multiMentionWaitSec === 'number'
            ? { multiMentionWaitSec: body.multiMentionWaitSec }
            : {}),
          ...(typeof body.bindChatId === 'string' && body.bindChatId.trim()
            ? { bindChatId: body.bindChatId.trim() }
            : {}),
          members,
        }

        const job = await manager.collabTeams.startCreateTeam(input)
        return ok({ ok: true, job })
      } catch (err) {
        return peerErrorResponse(err)
      }
    },
  },
  {
    method: 'GET',
    pattern: '/collab-teams/jobs/:jobId',
    policy: 'console_admin',
    handler: ({ manager, params }) => {
      const job = manager.collabTeams?.getJob(params.jobId!)
      if (!job) {
        return ok({ ok: false, error: 'team_job_not_found' }, 404)
      }
      return ok({ ok: true, job })
    },
  },
  {
    method: 'GET',
    pattern: '/groups/:botId/:chatId/collab/candidates',
    policy: 'console_admin',
    handler: async ({ manager, params }) => {
      try {
        const candidates = await manager.peerCollab.listGroupCollabCandidates(
          params.botId!,
          params.chatId!,
        )
        return ok({ ok: true, candidates })
      } catch (err) {
        return peerErrorResponse(err)
      }
    },
  },
  {
    method: 'GET',
    pattern: '/agent/peer/list',
    policy: 'owner_or_cli_no_operator',
    handler: ({ manager, url, request, auth }) => {
      try {
        const extSessionId = request.externalSessionId?.trim() || undefined
        const headerSessionId = request.sessionId?.trim() || undefined
        const querySessionId = url.searchParams.get('sessionId')?.trim() || undefined
        if (
          auth.isCliAuthenticated &&
          querySessionId &&
          headerSessionId &&
          querySessionId !== headerSessionId
        ) {
          return ok(
            {
              ok: false,
              code: 'peer_cross_session_forbidden',
              error: '禁止跨会话查询多智能体协作伙伴列表',
            },
            403,
          )
        }
        const sessionId = auth.isCliAuthenticated
          ? headerSessionId || querySessionId
          : querySessionId || headerSessionId
        const botId = url.searchParams.get('botId')?.trim() || undefined
        const chatId = url.searchParams.get('chatId')?.trim() || undefined
        const result = manager.peerCollab.listGroupPeers({
          ...(sessionId ? { sessionId } : {}),
          ...(extSessionId ? { externalSessionId: extSessionId } : {}),
          ...(botId ? { botId } : {}),
          ...(chatId ? { chatId } : {}),
          enforceCliScope: auth.isCliAuthenticated,
        })
        return ok({ ok: true, ...result })
      } catch (err) {
        return peerErrorResponse(err)
      }
    },
  },
  {
    method: 'POST',
    pattern: '/agent/peer/handoff',
    policy: 'owner_or_cli_no_operator',
    maxBodyBytes: UPLOAD_MAX_BODY_BYTES,
    handler: async ({ manager, request, auth }) => {
      try {
        const extSessionId = request.externalSessionId?.trim() || undefined
        const headerSessionId = request.sessionId?.trim() || undefined
        const body = bodyRecord(request.body) as {
          sessionId?: unknown
          botId?: unknown
          chatId?: unknown
          to?: unknown
          summary?: unknown
          artifacts?: unknown
          files?: unknown
          immediate?: unknown
        }
        const bodySessionId =
          typeof body.sessionId === 'string' ? body.sessionId.trim() || undefined : undefined
        if (
          auth.isCliAuthenticated &&
          bodySessionId &&
          headerSessionId &&
          bodySessionId !== headerSessionId
        ) {
          return ok(
            {
              ok: false,
              code: 'peer_cross_session_forbidden',
              error: '禁止跨会话发起多智能体交棒',
            },
            403,
          )
        }
        const to = typeof body.to === 'string' ? body.to.trim() : ''
        if (!to) {
          return ok({ ok: false, code: 'missing_target', error: '必须指定交棒目标伙伴（--to）' }, 400)
        }
        const summary = typeof body.summary === 'string' ? body.summary : ''
        const sessionId = auth.isCliAuthenticated
          ? headerSessionId || bodySessionId
          : bodySessionId || headerSessionId

        const res = await manager.peerCollab.stageOrDispatchHandoff({
          ...(sessionId ? { sessionId } : {}),
          ...(extSessionId ? { externalSessionId: extSessionId } : {}),
          ...(typeof body.botId === 'string' && body.botId.trim()
            ? { botId: body.botId.trim() }
            : {}),
          ...(typeof body.chatId === 'string' && body.chatId.trim()
            ? { chatId: body.chatId.trim() }
            : {}),
          to,
          summary,
          ...(Array.isArray(body.artifacts) ? { artifacts: body.artifacts } : {}),
          ...(Array.isArray(body.files)
            ? { files: body.files as PendingPeerHandoffFile[] }
            : {}),
          ...(body.immediate === true ? { immediate: true } : {}),
          enforceCliScope: auth.isCliAuthenticated,
        })
        return ok({ ok: true, ...res })
      } catch (err) {
        return peerErrorResponse(err)
      }
    },
  },
  {
    method: 'POST',
    pattern: '/agent/peer/ask',
    policy: 'owner_or_cli_no_operator',
    handler: async ({ manager, request, auth }) => {
      try {
        const extSessionId = request.externalSessionId?.trim() || undefined
        const headerSessionId = request.sessionId?.trim() || undefined
        const body = bodyRecord(request.body) as {
          sessionId?: unknown
          botId?: unknown
          chatId?: unknown
          to?: unknown
          question?: unknown
          context?: unknown
          artifacts?: unknown
          timeoutMs?: unknown
          deep?: unknown
        }
        const bodySessionId =
          typeof body.sessionId === 'string' ? body.sessionId.trim() || undefined : undefined
        if (
          auth.isCliAuthenticated &&
          bodySessionId &&
          headerSessionId &&
          bodySessionId !== headerSessionId
        ) {
          return ok(
            {
              ok: false,
              code: 'peer_cross_session_forbidden',
              error: '禁止跨会话发起同机伙伴静默咨询',
            },
            403,
          )
        }
        const to = typeof body.to === 'string' ? body.to.trim() : ''
        if (!to) {
          return ok({ ok: false, code: 'missing_target', error: '必须指定咨询目标伙伴（--to）' }, 400)
        }
        const question = typeof body.question === 'string' ? body.question : ''
        const sessionId = auth.isCliAuthenticated
          ? headerSessionId || bodySessionId
          : bodySessionId || headerSessionId
        const res = await manager.localPeerBus.executePeerAsk({
          ...(sessionId ? { sessionId } : {}),
          ...(extSessionId ? { externalSessionId: extSessionId } : {}),
          ...(typeof body.botId === 'string' && body.botId.trim()
            ? { botId: body.botId.trim() }
            : {}),
          ...(typeof body.chatId === 'string' && body.chatId.trim()
            ? { chatId: body.chatId.trim() }
            : {}),
          to,
          question,
          ...(typeof body.context === 'string' && body.context.trim()
            ? { context: body.context }
            : {}),
          ...(Array.isArray(body.artifacts) ? { artifacts: body.artifacts } : {}),
          ...(typeof body.timeoutMs === 'number' && Number.isFinite(body.timeoutMs)
            ? { timeoutMs: body.timeoutMs }
            : {}),
          ...(body.deep === true ? { deep: true } : {}),
          ...(request.signal ? { signal: request.signal } : {}),
          enforceCliScope: auth.isCliAuthenticated,
        })
        return ok({ ok: true, ...res })
      } catch (err) {
        return peerErrorResponse(err)
      }
    },
  },
  {
    method: 'GET',
    pattern: '/agent/peer/active',
    policy: 'owner_or_cli_no_operator',
    handler: ({ manager, url, request, auth }) => {
      try {
        const extSessionId = request.externalSessionId?.trim() || undefined
        const headerSessionId = request.sessionId?.trim() || undefined
        const querySessionId = url.searchParams.get('sessionId')?.trim() || undefined
        if (
          auth.isCliAuthenticated &&
          querySessionId &&
          headerSessionId &&
          querySessionId !== headerSessionId
        ) {
          return ok(
            {
              ok: false,
              code: 'peer_cross_session_forbidden',
              error: '禁止跨会话查询活跃协作伙伴状态',
            },
            403,
          )
        }
        const sessionId = auth.isCliAuthenticated
          ? headerSessionId || querySessionId
          : querySessionId || headerSessionId
        const botId = url.searchParams.get('botId')?.trim() || undefined
        const chatId = url.searchParams.get('chatId')?.trim() || undefined
        const result = manager.peerCollab.listActivePeers({
          ...(sessionId ? { sessionId } : {}),
          ...(extSessionId ? { externalSessionId: extSessionId } : {}),
          ...(botId ? { botId } : {}),
          ...(chatId ? { chatId } : {}),
          enforceCliScope: auth.isCliAuthenticated,
        })
        return ok({ ok: true, ...result })
      } catch (err) {
        return peerErrorResponse(err)
      }
    },
  },
  {
    method: 'POST',
    pattern: '/agent/peer/stop',
    policy: 'owner_or_cli_no_operator',
    handler: async ({ manager, request, auth }) => {
      try {
        const extSessionId = request.externalSessionId?.trim() || undefined
        const headerSessionId = request.sessionId?.trim() || undefined
        const body = bodyRecord(request.body) as {
          sessionId?: unknown
          botId?: unknown
          chatId?: unknown
          to?: unknown
          askId?: unknown
          scope?: unknown
          threadId?: unknown
          rootId?: unknown
        }
        const bodySessionId =
          typeof body.sessionId === 'string' ? body.sessionId.trim() || undefined : undefined
        if (
          auth.isCliAuthenticated &&
          bodySessionId &&
          headerSessionId &&
          bodySessionId !== headerSessionId
        ) {
          return ok(
            {
              ok: false,
              code: 'peer_cross_session_forbidden',
              error: '禁止跨会话精准停止协作伙伴',
            },
            403,
          )
        }
        const sessionId = auth.isCliAuthenticated
          ? headerSessionId || bodySessionId
          : bodySessionId || headerSessionId
        const rawScope = typeof body.scope === 'string' ? body.scope.trim() : undefined
        const scope =
          rawScope === 'ask' || rawScope === 'turn' || rawScope === 'all' ? rawScope : undefined
        if (rawScope && !scope) {
          return ok(
            { ok: false, code: 'invalid_scope', error: '--scope 仅支持 ask | turn | all' },
            400,
          )
        }
        const result = await manager.peerCollab.stopSinglePeer({
          ...(sessionId ? { sessionId } : {}),
          ...(extSessionId ? { externalSessionId: extSessionId } : {}),
          ...(typeof body.botId === 'string' && body.botId.trim()
            ? { botId: body.botId.trim() }
            : {}),
          ...(typeof body.chatId === 'string' && body.chatId.trim()
            ? { chatId: body.chatId.trim() }
            : {}),
          ...(typeof body.to === 'string' && body.to.trim() ? { to: body.to.trim() } : {}),
          ...(typeof body.askId === 'string' && body.askId.trim()
            ? { askId: body.askId.trim() }
            : {}),
          ...(scope ? { scope } : {}),
          ...(typeof body.threadId === 'string' && body.threadId.trim()
            ? { threadId: body.threadId.trim() }
            : {}),
          ...(typeof body.rootId === 'string' && body.rootId.trim()
            ? { rootId: body.rootId.trim() }
            : {}),
          enforceCliScope: auth.isCliAuthenticated,
        })
        return ok({ ok: true, ...result })
      } catch (err) {
        return peerErrorResponse(err)
      }
    },
  },
]
