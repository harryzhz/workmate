import { MAX_COLLAB_HOPS, TEAM_MAX_HOPS_OPTIONS } from './collab-team-model.js'
import { SelectMenu, SettingRow } from './fields.js'

export function TeamHopLimitRow({
  value,
  teamDefault,
  onChange,
}: {
  value: number
  teamDefault?: number
  onChange: (value: number) => void
}) {
  const isBinding = teamDefault !== undefined
  const options = isBinding
    ? [{ value: '0', label: `跟随小队默认（${teamDefault} 轮）` }, ...TEAM_MAX_HOPS_OPTIONS]
    : TEAM_MAX_HOPS_OPTIONS
  return (
    <SettingRow
      title={isBinding ? '连续协作上限' : '默认连续协作上限'}
      desc={`同一话题可连续接力 1–${MAX_COLLAB_HOPS} 轮，人类发言后重新计数`}
    >
      <SelectMenu
        value={String(value)}
        options={options}
        maxVisibleRows={8}
        searchPlaceholder="搜索轮次"
        onChange={(next) => onChange(Number(next))}
      />
    </SettingRow>
  )
}
