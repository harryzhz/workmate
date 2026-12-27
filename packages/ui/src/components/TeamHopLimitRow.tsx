import { MAX_COLLAB_HOPS, MIN_COLLAB_HOPS, clampCollabMaxHops } from './collab-team-model.js'
import { NestedSettings, NumberField, SelectMenu, SettingRow } from './fields.js'

const description = `同一话题可连续接力 ${MIN_COLLAB_HOPS}–${MAX_COLLAB_HOPS} 轮，人类发言后重新计数`

interface HopLimitProps {
  value: number
  onChange: (value: number) => void
}

export function CollabHopLimitRow({
  value,
  onChange,
  fallback,
  title = '连续协作上限',
  nested = false,
}: HopLimitProps & { fallback?: number; title?: string; nested?: boolean }) {
  return (
    <SettingRow title={title} desc={nested ? undefined : description}>
      <NumberField
        value={value}
        min={MIN_COLLAB_HOPS}
        max={MAX_COLLAB_HOPS}
        step={1}
        suffix="轮"
        onChange={(next) => onChange(clampCollabMaxHops(next, fallback))}
      />
    </SettingRow>
  )
}

export function TeamHopLimitRow({
  value,
  teamDefault,
  onChange,
}: HopLimitProps & { teamDefault?: number }) {
  if (teamDefault === undefined) {
    return <CollabHopLimitRow title="默认连续协作上限" value={value} onChange={onChange} />
  }

  const custom = value > 0
  return (
    <>
      <SettingRow title="连续协作上限" desc={description}>
        <SelectMenu
          value={custom ? 'custom' : 'inherit'}
          options={[
            { value: 'inherit', label: `跟随小队默认（${teamDefault} 轮）` },
            { value: 'custom', label: '自定义上限' },
          ]}
          onChange={(next) => onChange(next === 'custom' ? clampCollabMaxHops(teamDefault) : 0)}
        />
      </SettingRow>
      {custom && (
        <NestedSettings>
          <CollabHopLimitRow
            nested
            title="最大连续轮次"
            value={value}
            fallback={teamDefault}
            onChange={onChange}
          />
        </NestedSettings>
      )}
    </>
  )
}
