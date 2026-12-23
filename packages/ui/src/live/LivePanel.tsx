import { useCallback, useLayoutEffect, useState, type CSSProperties } from 'react'
import { LIMIT, type Assumptions, type LiveAnswer, type LivePlan } from '@workmate/live'
import { ForecastChart } from './ForecastChart.js'
import { HandoverEditor } from './Handover.js'
import { Replay } from './Replay.js'
import {
  assumptionText, assumptions, changeAssumptions, fitTarget, forecast, number, rate, type Handover,
} from './scenario.js'

interface Selection {
  values: Assumptions
  undo: Assumptions[]
  cursor: number
  pane?: 'history' | 'handover'
  draft: Handover
}
interface Props {
  answer: LiveAnswer
  identity: string
  revision?: string
  quote: (text: string) => boolean
}

// Session/turn/step and validated base inputs identify the transient preview. Only the matching
// final assistant revision can take it over. Keep recent drafts in this tab's memory, never on disk.
const selections = new Map<string, Selection>()
function useSelection({ identity, revision, answer }: Props) {
  const key = JSON.stringify([identity, revision])
  const preview = JSON.stringify([identity, null])
  const [state, set] = useState<Selection>(() => selections.get(key) ?? selections.get(preview) ?? {
    values: assumptions(answer.plan), cursor: 0, undo: [],
    draft: { audience: '值班同学', recipient: '', note: '' },
  })
  useLayoutEffect(() => {
    if (revision) selections.delete(preview)
    selections.delete(key)
    selections.set(key, state)
    if (selections.size > 32) selections.delete(selections.keys().next().value!)
  }, [key, preview, revision, state])
  return [state, set] as const
}

function Slider({ label, unit, value, min, max, change }: {
  label: string; unit: string; value: number; min: number; max: number; change: (next: number) => void
}) {
  return <label>
    <span className="wm-live-row">{label}<b>{value < 0 ? '不限' : number(value) + unit}</b></span>
    <input type="range" min={min} max={max} value={value} aria-label={label}
      style={{ '--progress': (value - min) * 100 / (max - min) + '%' } as CSSProperties}
      aria-valuetext={value < 0 ? '不限' : value + unit} onChange={e => change(e.target.valueAsNumber)} />
  </label>
}

function Controls({ plan, initial, change }: {
  plan: LivePlan; initial: LivePlan; change: (next: Assumptions) => void
}) {
  const cut = forecast(initial)
  const patch = (part: Partial<Assumptions>) => change({ ...assumptions(plan), ...part })
  const maxRate = Math.min(LIMIT.rate, Math.max(100, initial.inflow * 2, cut.required * 2, (initial.cap ?? 0) * 2))
  return <div className="wm-live-controls">
    <Slider label="目标" unit=" 分钟" min={1} max={Math.min(LIMIT.minutes, Math.max(60, initial.minutes * 2, plan.minutes))}
      value={plan.minutes} change={minutes => change(fitTarget(plan, minutes))} />
    <Slider label="并发规模" unit=" 组" min={1}
      max={Math.min(LIMIT.groups, Math.max(24, initial.groups * 2, cut.minGroups * 2, plan.groups))}
      value={plan.groups} change={groups => patch({ groups })} />
    <Slider label="每秒流入" unit=" 条" min={0} max={Math.max(maxRate, plan.inflow)}
      value={plan.inflow} change={inflow => patch({ inflow })} />
    <Slider label="写入上限" unit=" 条/秒" min={-1} max={Math.max(maxRate, plan.cap ?? 0)}
      value={plan.cap ?? -1} change={cap => patch({ cap: cap < 0 ? null : cap })} />
  </div>
}

function Verdict({ plan }: { plan: LivePlan }) {
  const f = forecast(plan)
  return <div aria-live="polite" className="wm-live-verdict">
    <h3>{f.status} · <em>{f.eta}</em></h3>
    <p>{f.target}。{f.advice}</p>
  </div>
}

export function LivePanel(props: Props) {
  const { answer: { plan: initial, history }, quote } = props
  const [state, set] = useSelection(props)
  const [line, type] = useState('')
  const [notice, notify] = useState('')
  const plan = { ...initial, ...state.values }
  const f = forecast(plan)
  const index = Math.min(state.cursor, history.length - 1)
  const point = history[index]
  const seek = useCallback((cursor: number) => set(s => ({ ...s, cursor })), [set])
  const toggle = (pane?: Selection['pane']) => set(s => ({ ...s, pane: s.pane === pane ? undefined : pane }))
  const change = (values: Assumptions) => {
    notify('')
    set(s => ({ ...s, values, undo: [...s.undo.slice(-31), s.values] }))
  }
  function apply() {
    const next = changeAssumptions(state.values, line)
    if (!next) return notify('可输入“目标10分钟，12组，流入3600，上限4800”或“取消上限”。请检查范围和单位。')
    change(next.minutes !== plan.minutes && !line.includes('组') && !line.includes('并发')
      ? fitTarget({ ...plan, ...next }, next.minutes) : next)
    type('')
  }
  const undo = state.undo.at(-1)
  const historyOpen = state.pane === 'history' && !!point
  return <section className="wm-live" aria-label="WorkMate Live">
    <div className="wm-live-layout">
      <div className="wm-live-main">
        <div className="wm-live-row"><strong>WorkMate Live</strong><small>本地推演 · 未执行</small></div>
        <Verdict plan={plan} />
        <div className="wm-live-graph">
          <div className="wm-live-row"><b>推演 {plan.groups} 组</b><small>虚线为原方案 · 从 {initial.at} 起算</small></div>
          <ForecastChart plan={plan} initial={initial} />
          <Controls plan={plan} initial={initial} change={change} />
          <div className="wm-live-row"><small>每组 {rate(plan.perGroup)} · 净消化 {rate(f.net)}</small>
            <button type="button" disabled={!undo} onClick={() => {
              if (undo) set({ ...state, values: undo, undo: state.undo.slice(0, -1) })
            }}>撤销</button></div>
        </div>
        <div className="wm-live-actions">
          {point && <button type="button" aria-expanded={historyOpen} onClick={() => toggle('history')}>回看历史</button>}
          <button type="button" aria-expanded={state.pane === 'handover'} onClick={() => toggle('handover')}>用这版做交接单</button>
          <button type="button" onClick={() => notify(quote(assumptionText(plan) + f.target + '。')
            ? '已引用到输入框，请补充问题后发送。' : '当前输入框不可用，可复制交接单继续提问。')}>引用到输入框</button>
        </div>
        <form className="wm-live-row" onSubmit={e => { e.preventDefault(); apply() }}>
          <input aria-label="调整假设" placeholder="例如，目标10分钟，12组" value={line} maxLength={100}
            onChange={e => type(e.target.value)} />
          <button disabled={!line.trim()} type="submit">试算</button>
        </form>
        {notice && <small role="status">{notice}</small>}
      </div>
      {(historyOpen || state.pane === 'handover') && <aside>
        <div className="wm-live-row"><small>{historyOpen ? '历史回放 · 不改变推演参数' : '交接预览 · 未发送'}</small>
          <button aria-label="收起" type="button" onClick={() => toggle()}>×</button></div>
        {historyOpen ? <Replay history={history} index={index} seek={seek} /> :
          <HandoverEditor plan={plan} point={point} draft={state.draft} change={draft => set({ ...state, draft })} />}
      </aside>}
    </div>
  </section>
}
