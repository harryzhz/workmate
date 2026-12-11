import { describe, expect, it } from 'vitest'
import {
  DEFAULT_COLLAB_TEAM_TEMPLATES,
  formatTeamMemberName,
  getCollabTeamTemplate,
  listCollabTeamTemplates,
} from '../src/collab-templates.js'

describe('collab team templates', () => {
  it('exposes built-in templates with valid coordinators and hop limits', () => {
    const templates = listCollabTeamTemplates()
    expect(templates).toBe(DEFAULT_COLLAB_TEAM_TEMPLATES)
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
    expect(getCollabTeamTemplate('  ')).toBeUndefined()
    expect(formatTeamMemberName('TL', 'Leader')).toBe('TL · Leader')
    expect(formatTeamMemberName('', 'Leader')).toBe('Leader')
    expect(formatTeamMemberName('TL', '')).toBe('TL')
  })
})
