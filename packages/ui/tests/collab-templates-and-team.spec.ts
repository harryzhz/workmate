import { describe, expect, it } from 'vitest'
import {
  DEFAULT_TEAM_MAX_HOPS,
  TEAM_MAX_HOPS_OPTIONS,
  applyCollabTeamTemplateToDraft,
  applyTeamPrefixToDraftMembers,
  buildCreateCollabTeamPayload,
  buildInitialTeamDraftMembers,
  switchMemberDraftSource,
} from '../src/components/collab-team-model.js'
import type { BotRecord, CollabTeamTemplate } from '../src/types.js'

const SAMPLE_TEMPLATE: CollabTeamTemplate = {
  id: 'dev-trio',
  name: '研发三剑客（主控 / 开发 / 验收）',
  summary: '三权分立研发小队',
  category: 'engineering',
  defaultMaxHops: 30,
  defaultMultiMentionWaitSec: 8,
  roles: [
    {
      key: 'leader',
      nameSuffix: 'Leader',
      roleName: '研发主控',
      roleSummary: '拆解任务与汇总拍板',
      description: '主控',
      systemPrompt: '你是主控',
      matchKeywords: ['leader', '主控'],
      isCoordinator: true,
    },
    {
      key: 'builder',
      nameSuffix: 'Builder',
      roleName: '开发实现',
      roleSummary: '编码实现与单测',
      description: '开发',
      systemPrompt: '你是开发',
      matchKeywords: ['builder', '开发'],
    },
    {
      key: 'verifier',
      nameSuffix: 'Verifier',
      roleName: '独立验收',
      roleSummary: '审查代码与实测验收',
      description: '验收',
      systemPrompt: '你是验收',
      matchKeywords: ['verifier', '验收'],
    },
  ],
}

describe('collab team templates UI model', () => {
  it('offers all 30 limits, including the old non-preset values', () => {
    expect(DEFAULT_TEAM_MAX_HOPS).toBe(30)
    expect(TEAM_MAX_HOPS_OPTIONS).toEqual(Array.from({ length: 30 }, (_, i) => ({
      value: String(i + 1), label: `${i + 1} 轮`,
    })))
  })

  it('applies template to group collab draft by matching candidate names and setting coordinator', () => {
    const res = applyCollabTeamTemplateToDraft({
      template: SAMPLE_TEMPLATE,
      currentConfig: { enabled: true, maxHops: 4, multiMentionWaitSec: 8, peers: [] },
      selfBot: { name: 'Alpha · Leader', openId: 'user_self' },
      candidates: [
        { openId: 'user_v', name: 'Alpha · Verifier', isLocal: true, localBotId: 'bot-v' },
        { openId: 'user_b', name: 'Alpha · Builder', isLocal: true, localBotId: 'bot-b' },
      ],
    })

    expect(res.matchedCount).toBe(2)
    expect(res.config.maxHops).toBe(30)
    expect(res.config.coordinatorOpenId).toBe('user_self')
    expect(res.config.peers.map((p) => p.roleSummary)).toEqual([
      '编码实现与单测',
      '审查代码与实测验收',
    ])
  })

  it('builds team member drafts, updates unedited prefixes, switches to existing bots, and builds API payload', () => {
    const initial = buildInitialTeamDraftMembers(SAMPLE_TEMPLATE, 'Core')
    expect(initial.map((m) => m.name)).toEqual(['Core · Leader', 'Core · Builder', 'Core · Verifier'])

    // Edit one member's name manually, then change prefix -> edited name is preserved.
    const edited = initial.map((m, idx) => (idx === 1 ? { ...m, name: 'CustomBuilder', nameEdited: true } : m))
    const reprefixed = applyTeamPrefixToDraftMembers(edited, 'Pay')
    expect(reprefixed.map((m) => m.name)).toEqual(['Pay · Leader', 'CustomBuilder', 'Pay · Verifier'])

    const existingBots = [{ id: 'bot-v', name: 'QA Bot' } as BotRecord]
    const switched = switchMemberDraftSource(reprefixed, 2, 'bot-v', 'Pay', existingBots)
    expect(switched[2]?.mode).toBe('existing')
    expect(switched[2]?.existingBotId).toBe('bot-v')
    expect(switched[2]?.name).toBe('QA Bot')

    const input = {
      template: SAMPLE_TEMPLATE,
      teamPrefix: 'Pay',
      defaultWorkingDir: '/tmp/repo',
      agentPreset: 'codex',
      runtimeProfileId: '',
      model: 'gpt-6.1-sol',
      reasoningEffort: 'high',
      bindChatId: 'chat_demo_1',
      members: switched,
    }
    const payload = buildCreateCollabTeamPayload(input)
    expect(buildCreateCollabTeamPayload({ ...input, maxHops: 17 }).maxHops).toBe(17)

    expect(payload.templateId).toBe('dev-trio')
    expect(payload.teamName).toBe('Pay')
    expect(payload.maxHops).toBe(30)
    expect(payload.bindChatId).toBe('chat_demo_1')
    expect(payload.members[2]).toMatchObject({
      roleKey: 'verifier',
      mode: 'existing',
      existingBotId: 'bot-v',
      applyRoleToExisting: false,
    })
  })
})
