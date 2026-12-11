import type {
  BotRecord,
  CollabTeamConfig,
  CollabTeamMember,
  CollabTeamRuntimeOverride,
  ConfigValueSource,
  EffectiveRoleLayer,
  ModelGroup,
  RuntimeOption,
} from '../types.js'
import { effectiveDefaultModel, formatRuntimeSummary } from './options.js'

export function formatConfigValueSource(source: ConfigValueSource): string {
  switch (source) {
    case 'bot_group':
      return '来自单伙伴本群覆写'
    case 'team_group':
      return '来自小队群设定'
    case 'team':
      return '来自小队设定'
    case 'bot':
    default:
      return '继承自数字伙伴默认'
  }
}

export function formatRoleLayerSourceTag(src: EffectiveRoleLayer['src']): string {
  switch (src) {
    case 'bot':
      return 'Layer 1 · 伙伴'
    case 'team':
      return 'Layer 2 · 小队'
    case 'group':
      return 'Layer 3 · 本群'
    case 'bot_group':
      return 'Layer 4 · 单伙伴特例'
  }
}

export function hasRuntimeOverrideValue(override?: CollabTeamRuntimeOverride | null): boolean {
  if (!override) return false
  return Boolean(
    override.agentPreset?.trim() ||
      override.runtimeProfileId?.trim() ||
      override.model?.trim() ||
      override.reasoningEffort?.trim(),
  )
}

export function buildDefaultRuntimeOverride(
  bot: BotRecord | undefined,
  runtimes: readonly RuntimeOption[],
  models: readonly ModelGroup[],
): CollabTeamRuntimeOverride {
  const preset =
    bot?.agentPreset?.trim() ||
    runtimes.find((r) => r.isDefault)?.id ||
    runtimes[0]?.id ||
    'standard'
  const rt = runtimes.find((r) => r.id === preset)
  const model =
    (preset === bot?.agentPreset ? bot?.model?.trim() : '') ||
    effectiveDefaultModel(rt, models)
  return {
    agentPreset: preset,
    runtimeProfileId: preset === bot?.agentPreset ? bot?.runtimeProfileId?.trim() || '' : '',
    model,
    reasoningEffort: preset === bot?.agentPreset ? bot?.reasoningEffort?.trim() || '' : '',
  }
}

export function formatMemberRuntimeOverride(
  override: CollabTeamRuntimeOverride | null | undefined,
  runtimes: readonly RuntimeOption[],
  models: readonly ModelGroup[],
): string {
  if (!hasRuntimeOverrideValue(override)) return ''
  return formatRuntimeSummary(
    override?.agentPreset || '',
    override?.model || '',
    override?.reasoningEffort || '',
    runtimes,
    models,
    override?.runtimeProfileId,
  )
}

export function getTeamsForBot(
  botId: string,
  teams: readonly CollabTeamConfig[],
): Array<{ readonly team: CollabTeamConfig; readonly member: CollabTeamMember }> {
  const result: Array<{ readonly team: CollabTeamConfig; readonly member: CollabTeamMember }> = []
  for (const team of teams) {
    const member = team.members.find((m) => m.botId === botId)
    if (member) result.push({ team, member })
  }
  return result
}

export function createClientMemberId(): string {
  return `tm_${Math.random().toString(36).slice(2, 10)}`
}

export const TEAM_MAX_HOPS_OPTIONS = [
  { value: '1', label: '1 轮' },
  { value: '2', label: '2 轮' },
  { value: '3', label: '3 轮' },
  { value: '4', label: '4 轮' },
  { value: '6', label: '6 轮' },
  { value: '8', label: '8 轮' },
  { value: '10', label: '10 轮' },
] as const
