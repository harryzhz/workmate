import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { FilterTabs } from '../components/fields.js'
import type {
  ObservabilityActivityMatrixPayload,
  ObservabilityHeatmapCell,
} from '../types.js'
import { useChartWidth } from './ObservabilityCharts.js'
import {
  buildActivityCalendarGrid,
  buildWeeklyAndCumulativeSeries,
  CALENDAR_WEEKDAY_LABELS,
  computeNiceAxisMax,
  formatCompactNumber,
  formatTokens,
  resolveHeatmapLevel,
  resolvePerceptualHeatmapLevel,
  WEEKDAY_LABELS,
  type ActivityCalendarDayCell,
  type ActivityWeeklySeriesPoint,
} from './observability-model.js'

type ActivityViewMode = 'daily' | 'weekly' | 'cumulative' | 'hourly'

const HOURS = Array.from({ length: 24 }, (_, h) => h)
const AXIS_HOURS = new Set([0, 4, 8, 12, 16, 20, 23])

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function todayLocalDayKey(): string {
  const now = new Date()
  return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`
}

function WeeklyTrendSvg({
  points,
  monthLabels,
  useTokenMetric,
  mode,
  hoverIdx,
  onHover,
}: {
  readonly points: readonly ActivityWeeklySeriesPoint[]
  readonly monthLabels: ReadonlyArray<{ readonly col: number; readonly label: string }>
  readonly useTokenMetric: boolean
  readonly mode: 'weekly' | 'cumulative'
  readonly hoverIdx: number | null
  readonly onHover: (idx: number | null) => void
}) {
  const gradId = useId()
  const [wrapRef, W] = useChartWidth(760)
  const H = 166
  const padL = 48
  const padR = 14
  const padT = 12
  const padB = 24
  const plotW = W - padL - padR
  const plotH = H - padT - padB

  const getValue = (p: ActivityWeeklySeriesPoint) => {
    if (mode === 'cumulative') return useTokenMetric ? p.cumTokens : p.cumCount
    return useTokenMetric ? p.tokens : p.count
  }

  const rawMax = Math.max(0, ...points.map(getValue))
  const yMax = computeNiceAxisMax(rawMax)
  const yTicks = [0, yMax / 2, yMax]
  const yFor = (val: number) => padT + plotH * (1 - Math.min(1, Math.max(0, val / yMax)))
  const count = Math.max(1, points.length)
  const slotW = plotW / count
  const barW = Math.max(3, Math.min(14, slotW * 0.68))
  const formatY = (val: number) => (useTokenMetric ? formatTokens(val) : formatCompactNumber(val))

  const lineCoords = points.map((p, idx) => ({
    x: padL + slotW * (idx + 0.5),
    y: yFor(getValue(p)),
  }))
  const linePath = lineCoords
    .map((pt, i) => `${i === 0 ? 'M' : 'L'} ${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`)
    .join(' ')
  const areaPath =
    lineCoords.length >= 2 && rawMax > 0
      ? `${linePath} L ${lineCoords[lineCoords.length - 1]!.x.toFixed(1)} ${(padT + plotH).toFixed(1)} L ${lineCoords[0]!.x.toFixed(1)} ${(padT + plotH).toFixed(1)} Z`
      : ''

  return (
    <div ref={wrapRef} className="fb-obs-cal-svg-wrap">
      <svg
        className="fb-obs-svg"
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label={mode === 'weekly' ? '近 53 周按周活跃趋势' : '近 53 周累计活跃趋势'}
        onMouseLeave={() => onHover(null)}
      >
        {mode === 'cumulative' && rawMax > 0 && (
          <defs>
            <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
              <stop
                offset="0%"
                stopColor="var(--dsw-alias-state-business-primary)"
                stopOpacity="0.22"
              />
              <stop
                offset="100%"
                stopColor="var(--dsw-alias-state-business-primary)"
                stopOpacity="0.01"
              />
            </linearGradient>
          </defs>
        )}

        {yTicks.map((tick, i) => {
          const y = yFor(tick)
          return (
            <g key={i}>
              <line
                x1={padL}
                x2={W - padR}
                y1={y}
                y2={y}
                className="fb-obs-grid-line"
                strokeDasharray={i === 0 ? undefined : '2 3'}
              />
              <text x={padL - 8} y={y + 3.5} textAnchor="end" className="fb-obs-axis-text">
                {formatY(tick)}
              </text>
            </g>
          )
        })}

        {mode === 'cumulative' && areaPath && <path d={areaPath} fill={`url(#${gradId})`} />}
        {mode === 'cumulative' && rawMax > 0 && (
          <path d={linePath} fill="none" className="fb-obs-line-primary" />
        )}

        {points.map((p, idx) => {
          const cx = padL + slotW * (idx + 0.5)
          const active = hoverIdx === idx
          const val = getValue(p)
          const y = yFor(val)
          return (
            <g key={p.startDayKey}>
              {active && (
                <line
                  x1={cx}
                  x2={cx}
                  y1={padT}
                  y2={padT + plotH}
                  className="fb-obs-crosshair"
                />
              )}
              {mode === 'weekly' && val > 0 && (
                <rect
                  x={cx - barW / 2}
                  y={y}
                  width={barW}
                  height={Math.max(2, padT + plotH - y)}
                  rx={2}
                  className="fb-obs-fill-primary"
                  data-active={active ? '' : undefined}
                />
              )}
              {mode === 'cumulative' && active && rawMax > 0 && (
                <circle cx={cx} cy={y} r={3.5} className="fb-obs-dot-primary" />
              )}
              <rect
                x={padL + slotW * idx}
                y={padT}
                width={slotW}
                height={plotH}
                fill="transparent"
                onMouseEnter={() => onHover(idx)}
              />
            </g>
          )
        })}

        {monthLabels.map((ml) => {
          const cx = padL + slotW * (ml.col + 0.5)
          return (
            <text
              key={`${ml.col}-${ml.label}`}
              x={cx}
              y={H - 6}
              textAnchor="start"
              className="fb-obs-axis-text"
            >
              {ml.label}
            </text>
          )
        })}
      </svg>
    </div>
  )
}

export function ActivityMatrixPanel({
  data,
  loading = false,
}: {
  readonly data: ObservabilityActivityMatrixPayload | null
  readonly loading?: boolean
}) {
  const calScrollRef = useRef<HTMLDivElement>(null)
  const [viewMode, setViewMode] = useState<ActivityViewMode>('daily')
  const [hoveredDayKey, setHoveredDayKey] = useState<string | null>(null)
  const [hoveredWeekIdx, setHoveredWeekIdx] = useState<number | null>(null)
  const [hoveredHourKey, setHoveredHourKey] = useState<string | null>(null)

  useEffect(() => {
    setHoveredDayKey(null)
    setHoveredWeekIdx(null)
    setHoveredHourKey(null)
  }, [viewMode])

  useEffect(() => {
    if (viewMode !== 'daily') return
    const el = calScrollRef.current
    if (!el) return
    const syncRightEdge = () => {
      if (el.scrollWidth > el.clientWidth + 1) {
        el.scrollLeft = el.scrollWidth - el.clientWidth
      }
    }
    syncRightEdge()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(syncRightEdge)
    ro.observe(el)
    return () => ro.disconnect()
  }, [viewMode, data?.rangeEndDay])

  const endDayKey = data?.rangeEndDay || todayLocalDayKey()
  const calendar = useMemo(
    () => buildActivityCalendarGrid(data?.days ?? [], endDayKey, 53),
    [data?.days, endDayKey],
  )
  const weeklySeries = useMemo(
    () => buildWeeklyAndCumulativeSeries(calendar.weeks),
    [calendar.weeks],
  )

  const dayMap = useMemo(() => {
    const map = new Map<string, ActivityCalendarDayCell>()
    for (const w of calendar.weeks) {
      for (const d of w.days) {
        if (!d.isFuture) map.set(d.dayKey, d)
      }
    }
    return map
  }, [calendar.weeks])

  const hourCellMap = useMemo(() => {
    const map = new Map<string, ObservabilityHeatmapCell>()
    for (const c of data?.cells ?? []) {
      map.set(`${c.dayOfWeek}:${c.hour}`, c)
    }
    return map
  }, [data?.cells])

  const monthByCol = useMemo(() => {
    const map = new Map<number, string>()
    for (const m of calendar.monthLabels) {
      map.set(m.col, m.label)
    }
    return map
  }, [calendar.monthLabels])

  const summary = data?.summary
  const hoveredDay = hoveredDayKey ? (dayMap.get(hoveredDayKey) ?? null) : null
  const hoveredWeek = hoveredWeekIdx !== null ? (weeklySeries[hoveredWeekIdx] ?? null) : null
  const hoveredHour = hoveredHourKey ? (hourCellMap.get(hoveredHourKey) ?? null) : null

  const windowTotalText =
    calendar.totalTokens > 0
      ? `${formatTokens(calendar.totalTokens)} Token`
      : calendar.totalCount > 0
        ? `${formatCompactNumber(calendar.totalCount)} 次交互`
        : ''

  const hoveredHourSharePct =
    hoveredHour && summary && summary.totalCount > 0 && hoveredHour.count > 0
      ? Math.round((hoveredHour.count / summary.totalCount) * 1000) / 10
      : 0

  const peakWeekTokens = useMemo(
    () => Math.max(0, ...weeklySeries.map((w) => (calendar.useTokenMetric ? w.tokens : w.count))),
    [weeklySeries, calendar.useTokenMetric],
  )

  return (
    <section className="fb-card fb-obs-panel" data-panel="activity-matrix">
      <div className="fb-obs-panel-head">
        <div className="fb-obs-panel-title-wrap">
          <h2 className="fb-obs-panel-title">活跃节律</h2>
        </div>

        <FilterTabs
          label="活跃节律视图切换"
          value={viewMode}
          options={[
            { value: 'daily' as const, label: '按天' },
            { value: 'weekly' as const, label: '按周' },
            { value: 'cumulative' as const, label: '累计' },
            { value: 'hourly' as const, label: '时段' },
          ]}
          onChange={setViewMode}
        />
      </div>

      {viewMode === 'daily' && (
        <div
          ref={calScrollRef}
          className="fb-obs-cal-scroll"
          data-loading={loading && !data ? '' : undefined}
          onMouseLeave={() => setHoveredDayKey(null)}
        >
          <div className="fb-obs-cal-inner">
            <div className="fb-obs-cal-months" aria-hidden="true">
              <span />
              {calendar.weeks.map((w) => (
                <span key={w.weekIndex} className="fb-obs-cal-month-lbl">
                  {monthByCol.get(w.weekIndex) ?? ''}
                </span>
              ))}
            </div>

            <div className="fb-obs-cal-body">
              <div className="fb-obs-cal-weekdays" aria-hidden="true">
                {CALENDAR_WEEKDAY_LABELS.map((lbl, idx) => (
                  <span key={lbl} className="fb-obs-cal-weekday">
                    {idx % 2 === 0 ? lbl : ''}
                  </span>
                ))}
              </div>

              <div
                className="fb-obs-cal-grid"
                role="grid"
                aria-label="近 53 周每日活跃热力图"
              >
                {calendar.weeks.map((week) =>
                  week.days.map((day) => {
                    if (day.isFuture) {
                      return (
                        <span
                          key={day.dayKey}
                          className="fb-obs-cal-cell"
                          data-future=""
                          aria-hidden="true"
                        />
                      )
                    }
                    const metric = calendar.useTokenMetric ? day.tokens : day.count
                    const level = resolvePerceptualHeatmapLevel(metric, calendar.maxDayMetric)
                    return (
                      <button
                        key={day.dayKey}
                        type="button"
                        className="fb-obs-cal-cell"
                        data-level={level}
                        data-today={day.isToday ? '' : undefined}
                        aria-label={`${day.dayKey} ${CALENDAR_WEEKDAY_LABELS[day.dayOfWeekSun0]} ${day.count}次交互`}
                        onMouseEnter={() => setHoveredDayKey(day.dayKey)}
                        onFocus={() => setHoveredDayKey(day.dayKey)}
                        onBlur={() =>
                          setHoveredDayKey((prev) => (prev === day.dayKey ? null : prev))
                        }
                      />
                    )
                  }),
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {(viewMode === 'weekly' || viewMode === 'cumulative') && (
        <WeeklyTrendSvg
          points={weeklySeries}
          monthLabels={calendar.monthLabels}
          useTokenMetric={calendar.useTokenMetric}
          mode={viewMode}
          hoverIdx={hoveredWeekIdx}
          onHover={setHoveredWeekIdx}
        />
      )}

      {viewMode === 'hourly' && (
        <div
          className="fb-obs-heat-grid"
          onMouseLeave={() => setHoveredHourKey(null)}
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
                const cell = hourCellMap.get(cellKey) ?? {
                  dayOfWeek: dow,
                  hour,
                  count: 0,
                  tokens: 0,
                }
                const level = resolveHeatmapLevel(cell.count, data?.maxCount ?? 0)
                return (
                  <button
                    key={hour}
                    type="button"
                    className="fb-obs-heat-cell"
                    data-level={level}
                    aria-label={`${dayLabel} ${pad2(hour)}点 ${cell.count}次`}
                    onMouseEnter={() => setHoveredHourKey(cellKey)}
                    onFocus={() => setHoveredHourKey(cellKey)}
                    onBlur={() =>
                      setHoveredHourKey((prev) => (prev === cellKey ? null : prev))
                    }
                  />
                )
              })}
            </div>
          ))}
        </div>
      )}

      <div className="fb-obs-cal-foot fb-num">
        <div className="fb-obs-cal-readout">
          {viewMode === 'daily' && hoveredDay ? (
            <>
              <strong className="fb-mono">
                {hoveredDay.dayKey} {CALENDAR_WEEKDAY_LABELS[hoveredDay.dayOfWeekSun0]}
              </strong>
              {hoveredDay.count > 0 || hoveredDay.tokens > 0 ? (
                <>
                  <span>{formatCompactNumber(hoveredDay.count)} 次交互</span>
                  {hoveredDay.tokens > 0 && <span>{formatTokens(hoveredDay.tokens)} Token</span>}
                </>
              ) : (
                <span className="fb-obs-muted">暂无活跃记录</span>
              )}
            </>
          ) : (viewMode === 'weekly' || viewMode === 'cumulative') && hoveredWeek ? (
            viewMode === 'weekly' ? (
              <>
                <strong className="fb-mono">{hoveredWeek.rangeLabel}</strong>
                <span>{formatCompactNumber(hoveredWeek.count)} 次交互</span>
                {hoveredWeek.tokens > 0 && <span>{formatTokens(hoveredWeek.tokens)} Token</span>}
                <span className="fb-obs-muted">活跃 {hoveredWeek.activeDays} 天</span>
              </>
            ) : (
              <>
                <strong className="fb-mono">截至 {hoveredWeek.endDayKey}</strong>
                {hoveredWeek.cumTokens > 0 && (
                  <span>累计 {formatTokens(hoveredWeek.cumTokens)} Token</span>
                )}
                <span>累计 {formatCompactNumber(hoveredWeek.cumCount)} 次交互</span>
              </>
            )
          ) : viewMode === 'hourly' && hoveredHour ? (
            <>
              <strong className="fb-mono">
                {WEEKDAY_LABELS[hoveredHour.dayOfWeek]} {pad2(hoveredHour.hour)}:00–
                {pad2(hoveredHour.hour)}:59
              </strong>
              <span>{formatCompactNumber(hoveredHour.count)} 次交互</span>
              {hoveredHour.tokens > 0 && <span>{formatTokens(hoveredHour.tokens)} Token</span>}
              {hoveredHourSharePct > 0 && (
                <span className="fb-obs-muted">占 {hoveredHourSharePct}%</span>
              )}
            </>
          ) : !summary ? (
            <span className="fb-obs-muted">{loading ? '正在加载活跃节律…' : '暂无活跃记录'}</span>
          ) : summary.totalCount === 0 && summary.totalTokens === 0 ? (
            <span className="fb-obs-muted">近 12 个月暂无活跃记录</span>
          ) : (
            <>
              <span
                title={`近 12 个月已历经 ${summary.totalDays} 天，活跃率 ${Math.round((summary.activeDays / Math.max(1, summary.totalDays)) * 100)}%`}
              >
                活跃 <strong className="fb-mono">{summary.activeDays}</strong> 天
              </span>
              {summary.currentStreakDays > 0 ? (
                <span title={`近 12 个月最长连续 ${summary.longestStreakDays} 天`}>
                  连续 <strong className="fb-mono">{summary.currentStreakDays}</strong> 天
                </span>
              ) : summary.longestStreakDays > 0 ? (
                <span>
                  最长连续 <strong className="fb-mono">{summary.longestStreakDays}</strong> 天
                </span>
              ) : null}
              {viewMode === 'weekly' && peakWeekTokens > 0 ? (
                <span>
                  周峰值{' '}
                  <strong className="fb-mono">
                    {calendar.useTokenMetric
                      ? formatTokens(peakWeekTokens)
                      : `${formatCompactNumber(peakWeekTokens)} 次`}
                  </strong>
                </span>
              ) : summary.peakCell ? (
                <span>
                  高峰{' '}
                  <strong className="fb-mono">
                    {WEEKDAY_LABELS[summary.peakCell.dayOfWeek]} {pad2(summary.peakCell.hour)}:00
                  </strong>
                </span>
              ) : null}
            </>
          )}
        </div>

        <div className="fb-obs-cal-foot-right">
          {(viewMode === 'daily' || viewMode === 'hourly') && (
            <span className="fb-obs-heat-legend" aria-label="活跃强度图例">
              <span className="fb-obs-muted">低</span>
              {[0, 1, 2, 3, 4].map((lv) => (
                <i key={lv} className="fb-obs-heat-swatch" data-level={lv} />
              ))}
              <span className="fb-obs-muted">高</span>
            </span>
          )}
          {windowTotalText && (
            <span className="fb-obs-cal-total fb-mono">{windowTotalText}</span>
          )}
        </div>
      </div>
    </section>
  )
}
