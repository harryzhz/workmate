import {
  CollabMaxHopsSchema,
  type CollabPeerEntry,
  type CollabTeamMemberGroupOverride,
  type CollabTeamRuntimeOverride,
} from '@workmate/channel-lark'
import { assertExistingWorkingDirectory } from '../fs-browser.js'
import { PeerCollabError } from '../peer/collab-service.js'
import type {
  UpsertCollabTeamBindingInput,
  UpsertCollabTeamInput,
  UpsertCollabTeamMemberInput,
} from '../peer/team-service.js'
import { bodyRecord, ok, type LarkRouteDefinition } from './router.js'

function teamErrorResponse(err: unknown) {
  if (err instanceof PeerCollabError) {
    return ok({ ok: false, code: err.code, error: err.message }, err.status)
  }
  return ok(
    { ok: false, error: err instanceof Error ? err.message : String(err) },
    400,
  )
}

function parseRuntimeOverride(raw: unknown): CollabTeamRuntimeOverride | null | undefined {
  if (raw === undefined) return undefined
  if (raw === null) return null
  if (typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  return {
    ...(typeof r.agentPreset === 'string' ? { agentPreset: r.agentPreset } : {}),
    ...(typeof r.runtimeProfileId === 'string' ? { runtimeProfileId: r.runtimeProfileId } : {}),
    ...(typeof r.model === 'string' ? { model: r.model } : {}),
    ...(typeof r.reasoningEffort === 'string' ? { reasoningEffort: r.reasoningEffort } : {}),
  }
}

function parseTeamInput(body: Record<string, unknown>): UpsertCollabTeamInput {
  const rawMembers = Array.isArray(body.members) ? body.members : []
  const members: UpsertCollabTeamMemberInput[] = rawMembers
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((m) => ({
      ...(typeof m.memberId === 'string' && m.memberId.trim() ? { memberId: m.memberId.trim() } : {}),
      botId: typeof m.botId === 'string' ? m.botId.trim() : '',
      ...(typeof m.roleName === 'string' ? { roleName: m.roleName } : {}),
      ...(typeof m.roleSummary === 'string' ? { roleSummary: m.roleSummary } : {}),
      ...(m.roleInheritanceMode === 'override' || m.roleInheritanceMode === 'append'
        ? { roleInheritanceMode: m.roleInheritanceMode }
        : {}),
      ...(typeof m.rolePrompt === 'string' ? { rolePrompt: m.rolePrompt } : {}),
      ...(m.runtimeOverride !== undefined
        ? { runtimeOverride: parseRuntimeOverride(m.runtimeOverride) ?? null }
        : {}),
      ...(typeof m.allowHandoff === 'boolean' ? { allowHandoff: m.allowHandoff } : {}),
      ...(typeof m.allowAsk === 'boolean' ? { allowAsk: m.allowAsk } : {}),
    }))

  return {
    ...(typeof body.id === 'string' && body.id.trim() ? { id: body.id.trim() } : {}),
    name: typeof body.name === 'string' ? body.name : '',
    ...(typeof body.description === 'string' ? { description: body.description } : {}),
    ...(typeof body.defaultWorkingDir === 'string'
      ? { defaultWorkingDir: body.defaultWorkingDir }
      : {}),
    ...(typeof body.defaultWorkspaceName === 'string'
      ? { defaultWorkspaceName: body.defaultWorkspaceName }
      : {}),
    ...(typeof body.sharedPrompt === 'string' ? { sharedPrompt: body.sharedPrompt } : {}),
    ...(typeof body.coordinatorMemberId === 'string'
      ? { coordinatorMemberId: body.coordinatorMemberId }
      : {}),
    ...('maxHops' in body ? { maxHops: CollabMaxHopsSchema.parse(body.maxHops) } : {}),
    ...(typeof body.multiMentionWaitSec === 'number'
      ? { multiMentionWaitSec: body.multiMentionWaitSec }
      : {}),
    members,
  }
}

function parseDraftTeam(body: Record<string, unknown>): Partial<UpsertCollabTeamInput> {
  const { members, ...draft } = parseTeamInput(body)
  return Array.isArray(body.members) ? { ...draft, members } : draft
}

function parseBindingPatch(body: Record<string, unknown>): UpsertCollabTeamBindingInput {
  let memberOverrides: Record<string, Partial<CollabTeamMemberGroupOverride>> | undefined
  if (body.memberOverrides && typeof body.memberOverrides === 'object' && !Array.isArray(body.memberOverrides)) {
    memberOverrides = {}
    for (const [mid, raw] of Object.entries(body.memberOverrides as Record<string, unknown>)) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
      const r = raw as Record<string, unknown>
      memberOverrides[mid] = {
        ...(typeof r.enabled === 'boolean' ? { enabled: r.enabled } : {}),
        ...(typeof r.roleName === 'string' ? { roleName: r.roleName } : {}),
        ...(r.roleMode === 'inherit' || r.roleMode === 'append' || r.roleMode === 'override'
          ? { roleMode: r.roleMode }
          : {}),
        ...(typeof r.rolePrompt === 'string' ? { rolePrompt: r.rolePrompt } : {}),
        ...(r.runtimeOverride !== undefined
          ? { runtimeOverride: parseRuntimeOverride(r.runtimeOverride) ?? null }
          : {}),
      }
    }
  }

  const replyModeOverride =
    body.replyModeOverride === 'inherit' ||
    body.replyModeOverride === 'new-topic' ||
    body.replyModeOverride === 'reply' ||
    body.replyModeOverride === 'chat'
      ? body.replyModeOverride
      : undefined
  const sessionModeOverride =
    body.sessionModeOverride === 'inherit' ||
    body.sessionModeOverride === 'thread' ||
    body.sessionModeOverride === 'per_message' ||
    body.sessionModeOverride === 'chat'
      ? body.sessionModeOverride
      : undefined

  return {
    ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
    ...(typeof body.workingDir === 'string' ? { workingDir: body.workingDir } : {}),
    ...(typeof body.workspaceName === 'string' ? { workspaceName: body.workspaceName } : {}),
    ...(typeof body.sharedPrompt === 'string' ? { sharedPrompt: body.sharedPrompt } : {}),
    ...(typeof body.coordinatorMemberId === 'string'
      ? { coordinatorMemberId: body.coordinatorMemberId }
      : {}),
    ...('maxHops' in body
      ? {
          maxHops: body.maxHops === null || body.maxHops === 0
            ? null
            : CollabMaxHopsSchema.parse(body.maxHops),
        }
      : {}),
    ...(body.multiMentionWaitSec === null || typeof body.multiMentionWaitSec === 'number'
      ? { multiMentionWaitSec: body.multiMentionWaitSec }
      : {}),
    ...(replyModeOverride ? { replyModeOverride } : {}),
    ...(sessionModeOverride ? { sessionModeOverride } : {}),
    ...(memberOverrides ? { memberOverrides } : {}),
    ...(Array.isArray(body.externalPeers)
      ? { externalPeers: body.externalPeers as CollabPeerEntry[] }
      : {}),
  }
}

export const collabTeamRoutes: readonly LarkRouteDefinition[] = [
  {
    method: 'GET',
    pattern: '/collab-teams',
    policy: 'owner_or_cli',
    handler: ({ manager }) =>
      ok({
        ok: true,
        teams: manager.collabTeamService.listTeams(),
        bindings: manager.collabTeamService.listBindings(),
      }),
  },
  {
    method: 'GET',
    pattern: '/collab-teams/:teamId',
    policy: 'owner_or_cli',
    handler: ({ manager, params }) => {
      const team = manager.collabTeamService.getTeam(params.teamId!)
      if (!team) {
        return ok({ ok: false, code: 'team_not_found', error: 'team_not_found' }, 404)
      }
      const bindings = manager.collabTeamService.listBindingsByTeamId(team.id)
      return ok({ ok: true, team, bindings })
    },
  },
  {
    method: 'POST',
    pattern: '/collab-teams',
    policy: 'console_admin',
    handler: ({ manager, request }) => {
      try {
        const body = bodyRecord(request.body)
        const defaultWorkingDir =
          typeof body.defaultWorkingDir === 'string' ? body.defaultWorkingDir.trim() : ''
        if (defaultWorkingDir) {
          assertExistingWorkingDirectory(defaultWorkingDir, '协作小队默认工作目录')
        }
        const team = manager.collabTeamService.createTeam(parseTeamInput(body))
        return ok({ ok: true, team }, 201)
      } catch (err) {
        return teamErrorResponse(err)
      }
    },
  },
  {
    method: 'PUT',
    pattern: '/collab-teams/:teamId',
    policy: 'console_admin',
    handler: async ({ manager, request, params }) => {
      try {
        const body = bodyRecord(request.body)
        const defaultWorkingDir =
          typeof body.defaultWorkingDir === 'string' ? body.defaultWorkingDir.trim() : ''
        if (defaultWorkingDir) {
          assertExistingWorkingDirectory(defaultWorkingDir, '协作小队默认工作目录')
        }
        const team = await manager.collabTeamService.updateTeam(
          params.teamId!,
          parseTeamInput(body),
        )
        return ok({ ok: true, team })
      } catch (err) {
        return teamErrorResponse(err)
      }
    },
  },
  {
    method: 'DELETE',
    pattern: '/collab-teams/:teamId',
    policy: 'console_admin_destructive',
    destructiveApproval: ({ manager, params }) => {
      const teamId = params.teamId ?? ''
      const target = manager.collabTeamService?.getTeam?.(teamId)
      return {
        toolName: 'console-admin:delete-collab-team',
        reason: target
          ? `解散协作小队「${target.name}」（${teamId}）并解除其全部群绑定（保留数字伙伴与单群配置）`
          : `解散协作小队「${teamId}」并解除其全部群绑定`,
      }
    },
    handler: ({ manager, params }) => {
      const deleted = manager.collabTeamService.deleteTeam(params.teamId!)
      return ok(
        deleted ? { ok: true } : { ok: false, code: 'team_not_found', error: 'team_not_found' },
        deleted ? 200 : 404,
      )
    },
  },
  {
    method: 'GET',
    pattern: '/collab-team-bindings',
    policy: 'owner_or_cli',
    handler: ({ manager, url }) => {
      const teamId = url.searchParams.get('teamId')?.trim() || ''
      const chatId = url.searchParams.get('chatId')?.trim() || ''
      let bindings = teamId
        ? manager.collabTeamService.listBindingsByTeamId(teamId)
        : manager.collabTeamService.listBindings()
      if (chatId) {
        bindings = bindings.filter((b) => b.chatId === chatId)
      }
      return ok({ ok: true, bindings })
    },
  },
  {
    method: 'PUT',
    pattern: '/collab-teams/:teamId/bindings/:chatId',
    policy: 'console_admin',
    handler: async ({ manager, request, url, params }) => {
      try {
        const body = bodyRecord(request.body)
        const workingDir = typeof body.workingDir === 'string' ? body.workingDir.trim() : ''
        if (workingDir) {
          assertExistingWorkingDirectory(workingDir, '协作小队本群共享工作目录')
        }
        const forceReplace =
          body.forceReplace === true || url.searchParams.get('forceReplace') === '1'
        const binding = await manager.collabTeamService.upsertGroupBinding(
          params.teamId!,
          params.chatId!,
          parseBindingPatch(body),
          { forceReplace },
        )
        return ok({ ok: true, binding })
      } catch (err) {
        return teamErrorResponse(err)
      }
    },
  },
  {
    method: 'DELETE',
    pattern: '/collab-teams/:teamId/bindings/:chatId',
    policy: 'console_admin',
    handler: ({ manager, params }) => {
      const deleted = manager.collabTeamService.deleteGroupBinding(params.teamId!, params.chatId!)
      return ok(
        deleted
          ? { ok: true }
          : { ok: false, code: 'binding_not_found', error: 'binding_not_found' },
        deleted ? 200 : 404,
      )
    },
  },
  {
    method: 'POST',
    pattern: '/collab-teams/adopt-group',
    policy: 'console_admin',
    handler: async ({ manager, request }) => {
      try {
        const body = bodyRecord(request.body)
        const botId = typeof body.botId === 'string' ? body.botId.trim() : ''
        const chatId = typeof body.chatId === 'string' ? body.chatId.trim() : ''
        const teamName = typeof body.teamName === 'string' ? body.teamName.trim() : undefined
        if (!botId || !chatId) {
          return ok(
            { ok: false, code: 'missing_params', error: '必须指定 botId 与 chatId' },
            400,
          )
        }
        const result = await manager.collabTeamService.adoptGroupAsTeam({
          botId,
          chatId,
          ...(teamName ? { teamName } : {}),
        })
        return ok({ ok: true, ...result }, 201)
      } catch (err) {
        return teamErrorResponse(err)
      }
    },
  },
  {
    method: 'POST',
    pattern: '/collab-teams/:teamId/bindings/:chatId/preview',
    policy: 'owner_or_cli',
    handler: ({ manager, request, params }) => {
      try {
        const body = bodyRecord(request.body)
        const memberId = typeof body.memberId === 'string' ? body.memberId.trim() : undefined
        const botId = typeof body.botId === 'string' ? body.botId.trim() : undefined
        const draftTeam =
          body.draftTeam && typeof body.draftTeam === 'object' && !Array.isArray(body.draftTeam)
            ? parseDraftTeam(body.draftTeam as Record<string, unknown>)
            : undefined
        const draftBinding =
          body.draftBinding &&
          typeof body.draftBinding === 'object' &&
          !Array.isArray(body.draftBinding)
            ? parseBindingPatch(body.draftBinding as Record<string, unknown>)
            : undefined
        const preview = manager.collabTeamService.previewEffectiveMember({
          teamId: params.teamId!,
          chatId: params.chatId!,
          ...(memberId ? { memberId } : {}),
          ...(botId ? { botId } : {}),
          ...(draftTeam ? { draftTeam } : {}),
          ...(draftBinding ? { draftBinding } : {}),
        })
        return ok({ ok: true, preview })
      } catch (err) {
        return teamErrorResponse(err)
      }
    },
  },
]
