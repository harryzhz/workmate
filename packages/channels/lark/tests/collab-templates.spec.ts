import { describe, expect, it } from 'vitest'
import {
  DEFAULT_COLLAB_TEAM_TEMPLATES,
  applyCollabTemplateToGroupConfig,
  formatTeamMemberName,
  getCollabTeamTemplate,
  listCollabTeamTemplates,
} from '../src/collab-templates.js'

describe('collab team templates', () => {
  it('exposes built-in templates with valid coordinators and hop limits', () => {
    const templates = listCollabTeamTemplates()
    expect(templates.length).toBeGreaterThanOrEqual(4)
    for (const tpl of templates) {
      expect(getCollabTeamTemplate(tpl.id)?.id).toBe(tpl.id)
      expect(tpl.defaultMaxHops).toBeGreaterThanOrEqual(1)
      expect(tpl.defaultMaxHops).toBeLessThanOrEqual(10)
      expect(tpl.roles.length).toBeGreaterThanOrEqual(2)
      expect(tpl.roles.filter((r) => r.isCoordinator).length).toBe(1)
      for (const role of tpl.roles) {
        expect(role.roleSummary.length).toBeLessThanOrEqual(120)
        expect(role.systemPrompt.trim().length).toBeGreaterThan(20)
      }
    }
    expect(formatTeamMemberName('TL', 'Leader')).toBe('TL · Leader')
    expect(formatTeamMemberName('', 'Leader')).toBe('Leader')
  })

  it('matches group candidates by role keyword and assigns coordinator and role summaries', () => {
    const trio = DEFAULT_COLLAB_TEAM_TEMPLATES.find((t) => t.id === 'dev-trio')!
    const result = applyCollabTemplateToGroupConfig({
      template: trio,
      currentConfig: { enabled: true, coordinatorOpenId: '', maxHops: 4, multiMentionWaitSec: 8, peers: [] },
      selfBot: { name: 'Alpha · Leader', openId: 'user_self_leader' },
      candidates: [
        { openId: 'user_verifier', name: 'Alpha · Verifier', localBotId: 'alpha-verifier', isLocal: true },
        { openId: 'user_builder', name: 'Alpha · Builder', localBotId: 'alpha-builder', isLocal: true },
      ],
    })

    expect(result.matchedCount).toBe(2)
    expect(result.totalOtherRoles).toBe(2)
    expect(result.config.enabled).toBe(true)
    expect(result.config.maxHops).toBe(6)
    expect(result.config.coordinatorOpenId).toBe('user_self_leader')
    expect(result.config.peers.map((p) => [p.openId, p.roleSummary])).toEqual([
      ['user_builder', trio.roles[1]!.roleSummary],
      ['user_verifier', trio.roles[2]!.roleSummary],
    ])
  })

  it('assigns peer as coordinator when current bot matches a non-coordinator role', () => {
    const trio = DEFAULT_COLLAB_TEAM_TEMPLATES.find((t) => t.id === 'dev-trio')!
    const result = applyCollabTemplateToGroupConfig({
      template: trio,
      currentConfig: { enabled: false, coordinatorOpenId: '', maxHops: 4, multiMentionWaitSec: 8, peers: [] },
      selfBot: { name: 'Alpha · Builder', openId: 'user_self_builder' },
      candidates: [
        { openId: 'user_leader', name: 'Alpha · Leader', localBotId: 'alpha-leader', isLocal: true },
        { openId: 'user_other', name: 'HelperBot', localBotId: 'helper-bot', isLocal: true },
      ],
    })

    expect(result.config.coordinatorOpenId).toBe('user_leader')
    expect(result.coordinatorName).toBe('Alpha · Leader')
    expect(result.matchedCount).toBe(2)
  })
})
