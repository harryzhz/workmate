import { useEffect, useMemo, useState } from 'react'
import type {
  ObservabilityActivityMatrixPayload,
  ObservabilityHeatmapCell,
} from '../types.js'
import {
  formatActivityMonthChipLabel,
  formatActivityRangeLabel,
  formatCompactNumber,
  formatTokens,
  resolveHeatmapLevel,
  WEEKDAY_LABELS,
} from './observability-model.js'

const HOURS = Array.from({ length: 24 }, (_, h) => h)
const AXIS_HOURS = new Set([0, 4, 8, 12, 16, 20, 23])

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

export function ActivityMatrixPanel({
  data,
  selectedMonth,
  loading = false,
  onSelectMonth,
}: {
  readonly data: ObservabilityActivityMatrixPayload | null
  readonly selectedMonth: string | null
  readonly loading?: boolean
  readonly onSelectMonth: (month: string | null) => void
}) {
  const [hoveredKey, setHoveredKey] = useState<string | null>(null)

  useEffect(() => {
    setHoveredKey(null)
  }, [selectedMonth])

  const cellMap = useMemo(() => {
    const map = new Map<string, ObservabilityHeatmapCell>()
    for (const c of data?.cells ?? []) {
      map.set(`${c.dayOfWeek}:${c.hour}`, c)
    }
    return map
  }, [data?.cells])

  const hovered = hoveredKey ? (cellMap.get(hoveredKey) ?? null) : null

  const months = data?.months ?? []
  const maxCount = data?.maxCount ?? 0
  const summary = data?.summary
  const maxMonthCount = useMemo(
    () => Math.max(0, ...months.map((m) => m.count)),
    [months],
  )

  const rangeLabel = data
    ? formatActivityRangeLabel(
        selectedMonth ? 'month' : 'year',
        selectedMonth,
        data.rangeStartMonth,
        data.rangeEndMonth,
      )
    : selectedMonth
      ? formatActivityRangeLabel('month', selectedMonth, '', '')
      : '近 12 个月'

  const hoveredSharePct =
    hovered && summary && summary.totalCount > 0 && hovered.count > 0
      ? Math.round((hovered.count / summary.totalCount) * 1000) / 10
      : 0

  const handleToggleMonth = (monthKey: string) => {
    onSelectMonth(selectedMonth === monthKey ? null : monthKey)
  }

  return (
    <section className="fb-card fb-obs-panel" data-panel="activity-matrix">
      <div className="fb-obs-panel-head">
        <div className="fb-obs-panel-title-wrap">
          <h2 className="fb-obs-panel-title">活跃节律</h2>
          <span className="fb-obs-panel-sub fb-mono">{rangeLabel}</span>
        </div>

        <div className="fb-obs-heat-legend" aria-label="活跃强度图例">
          <span className="fb-obs-muted">低</span>
          {[0, 1, 2, 3, 4].map((lv) => (
            <i key={lv} className="fb-obs-heat-swatch" data-level={lv} />
          ))}
          <span className="fb-obs-muted">高</span>
        </div>
      </div>

      <div className="fb-obs-hud fb-num">
        {hovered ? (
          <>
            <strong className="fb-mono">
              {WEEKDAY_LABELS[hovered.dayOfWeek]} {pad2(hovered.hour)}:00–{pad2(hovered.hour)}:59
            </strong>
            <span>{formatCompactNumber(hovered.count)} 次交互</span>
            {hovered.tokens > 0 && <span>{formatTokens(hovered.tokens)} Token</span>}
            {hoveredSharePct > 0 && <span className="fb-obs-muted">占 {hoveredSharePct}%</span>}
          </>
        ) : !summary ? (
          <span>{loading ? '正在加载活跃节律…' : '暂无活跃记录'}</span>
        ) : summary.totalCount === 0 && summary.totalTokens === 0 ? (
          <span>{selectedMonth ? `${rangeLabel}暂无活跃记录` : '近 12 个月暂无活跃记录'}</span>
        ) : (
          <>
            <span
              title={`统计期内已历经 ${summary.totalDays} 天，活跃率 ${Math.round((summary.activeDays / Math.max(1, summary.totalDays)) * 100)}%`}
            >
              活跃 <strong className="fb-mono">{summary.activeDays}</strong> 天
            </span>
            {summary.currentStreakDays > 0 ? (
              <span title={`统计期内最长连续 ${summary.longestStreakDays} 天`}>
                连续 <strong className="fb-mono">{summary.currentStreakDays}</strong> 天
              </span>
            ) : summary.longestStreakDays > 0 ? (
              <span>
                最长连续 <strong className="fb-mono">{summary.longestStreakDays}</strong> 天
              </span>
            ) : null}
            {summary.peakCell && (
              <span
                title={`高峰时段累计 ${formatCompactNumber(summary.peakCell.count)} 次交互${summary.peakCell.tokens > 0 ? ` · ${formatTokens(summary.peakCell.tokens)} Token` : ''}`}
              >
                高峰{' '}
                <strong className="fb-mono">
                  {WEEKDAY_LABELS[summary.peakCell.dayOfWeek]} {pad2(summary.peakCell.hour)}:00
                </strong>
              </span>
            )}
            <span>
              <strong className="fb-mono">{formatCompactNumber(summary.totalCount)}</strong> 次交互
            </span>
            {summary.totalTokens > 0 && (
              <span>
                <strong className="fb-mono">{formatTokens(summary.totalTokens)}</strong> Token
              </span>
            )}
          </>
        )}
      </div>

      <div
        className="fb-obs-heat-grid"
        data-loading={loading && data ? '' : undefined}
        onMouseLeave={() => setHoveredKey(null)}
      >
        <div className="fb-obs-heat-axis-row">
          <span />
          {HOURS.map((h) => (
            <span
              key={h}
              className="fb-obs-heat-hour fb-mono"
              data-end={h === 23 ? '' : undefined}
            >
              {AXIS_HOURS.has(h) ? pad2(h) : ''}
            </span>
          ))}
        </div>
        {WEEKDAY_LABELS.map((dayLabel, dow) => (
          <div key={dayLabel} className="fb-obs-heat-row">
            <span className="fb-obs-heat-day">{dayLabel}</span>
            {HOURS.map((hour) => {
              const cellKey = `${dow}:${hour}`
              const cell = cellMap.get(cellKey) ?? {
                dayOfWeek: dow,
                hour,
                count: 0,
                tokens: 0,
              }
              const level = resolveHeatmapLevel(cell.count, maxCount)
              return (
                <button
                  key={hour}
                  type="button"
                  className="fb-obs-heat-cell"
                  data-level={level}
                  aria-label={`${dayLabel} ${pad2(hour)}点 ${cell.count}次`}
                  onMouseEnter={() => setHoveredKey(cellKey)}
                  onFocus={() => setHoveredKey(cellKey)}
                  onBlur={() => setHoveredKey((prev) => (prev === cellKey ? null : prev))}
                />
              )
            })}
          </div>
        ))}
      </div>

      {months.length > 0 && (
        <div className="fb-obs-month-strip" role="group" aria-label="按月或全年切换活跃矩阵">
          <button
            type="button"
            className="fb-obs-month-year"
            aria-pressed={selectedMonth === null}
            onClick={() => onSelectMonth(null)}
          >
            全年
          </button>
          <span className="fb-obs-month-sep" aria-hidden="true" />
          <div className="fb-obs-month-list">
            {months.map((m, idx) => {
              const active = selectedMonth === m.monthKey
              const level = resolveHeatmapLevel(m.count, maxMonthCount)
              const label = formatActivityMonthChipLabel(m, idx, months)
              const tip =
                m.count > 0 || m.tokens > 0
                  ? `${m.year}年${m.month}月 · 活跃 ${m.activeDays} 天 · ${formatCompactNumber(m.count)} 次交互${m.tokens > 0 ? ` · ${formatTokens(m.tokens)} Token` : ''}`
                  : `${m.year}年${m.month}月 · 暂无活跃记录`
              return (
                <button
                  key={m.monthKey}
                  type="button"
                  className="fb-obs-month-btn fb-num"
                  aria-pressed={active}
                  data-empty={m.count === 0 && m.tokens === 0 ? '' : undefined}
                  title={tip}
                  onClick={() => handleToggleMonth(m.monthKey)}
                >
                  <span>{label}</span>
                  <i className="fb-obs-month-meter" data-level={level} aria-hidden="true" />
                </button>
              )
            })}
          </div>
        </div>
      )}
    </section>
  )
}
