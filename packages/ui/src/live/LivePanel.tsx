import type { LiveAnswer } from '@workmate/live'
import { ForecastChart } from './ForecastChart.js'
import { count, forecast, rate } from './scenario.js'

export function LivePanel({ answer: { plan, history } }: { answer: LiveAnswer }) {
  const result = forecast(plan)
  return <section className="wm-live wm-forecast" aria-label="历史推演">
    <div>
      <small>历史推演 · {plan.at} 起算</small>
      <h3>{result.status} · <em>{result.eta}</em></h3>
      <p>{result.target}。{result.advice}</p>
    </div>
    <div>
      <small>{plan.groups} 组，每组 {rate(plan.perGroup)}，流入 {rate(plan.inflow)}，
        {plan.cap === null ? '无写入上限' : '写入上限 ' + rate(plan.cap)}</small>
      <ForecastChart plan={plan} />
    </div>
    {history.length > 0 && <div className="wm-forecast-history">
      <small>历史采样 · 用户提供</small>
      <ul>{history.map(point => <li key={point.at}>
        <b>{point.at} {point.event}</b>
        <span>积压 {count(point.backlog)} 条，流入 {rate(point.inflow)}，写入 {rate(point.written)}</span>
      </li>)}</ul>
    </div>}
  </section>
}
