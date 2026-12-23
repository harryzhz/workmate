import { useEffect, useRef, useState, type CSSProperties } from 'react'
import type { Sample } from '@workmate/live'
import { count, number, rate } from './scenario.js'

export function Replay({ history, index, seek }: {
  history: Sample[]; index: number; seek: (value: number) => void
}) {
  const [playing, setPlaying] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const sample = history[index]!
  const gap = sample.inflow - sample.written
  const peak = Math.max(1, sample.inflow, sample.written)
  useEffect(() => {
    if (!playing) return
    const pause = () => setPlaying(false)
    const hidden = () => { if (document.hidden) pause() }
    const observer = new IntersectionObserver(entries => { if (!entries[0]?.isIntersecting) pause() })
    observer.observe(ref.current!)
    document.addEventListener('visibilitychange', hidden)
    const timer = setTimeout(() => {
      if (index >= history.length - 1 || document.hidden) pause()
      else seek(index + 1)
    }, 1600)
    return () => {
      clearTimeout(timer)
      observer.disconnect()
      document.removeEventListener('visibilitychange', hidden)
    }
  }, [playing, index, history.length, seek])
  function move(i: number) { setPlaying(false); seek(i) }
  return <div ref={ref} className="wm-replay">
    <div className="wm-live-row"><strong>{sample.at}　{sample.event ?? '采样'}</strong>
      <small>采样 {index + 1} / {history.length}</small></div>
    <h3>{gap > 0 ? '写入还差 ' : gap < 0 ? '净消化 ' : '流入与写入持平'}
      {gap !== 0 && <em>{rate(Math.abs(gap))}</em>}</h3>
    <div className="wm-live-flow" aria-hidden="true">
      <i style={{ width: sample.inflow / peak * 100 + '%' }} />
      <i style={{ width: sample.written / peak * 100 + '%' }} />
    </div>
    <div className="wm-live-metrics">
      <span>流入 / 秒<b>{number(sample.inflow)}</b></span>
      <span>积压 / 条<b>{count(sample.backlog)}</b></span>
      <span>写入 / 秒<b>{number(sample.written)}</b></span>
    </div>
    <small>只回放已提供的采样，缺失时段不作推断。</small>
    {history.length > 1 && <>
      <div className="wm-live-row">
        <button type="button" onClick={() => {
          if (!playing && index === history.length - 1) seek(0)
          setPlaying(!playing)
        }}>{playing ? '暂停' : '播放'}</button>
        <input type="range" min={0} max={history.length - 1} value={index}
          style={{ '--progress': index * 100 / (history.length - 1) + '%' } as CSSProperties}
          aria-label="历史采样" aria-valuetext={sample.at} onChange={e => move(e.target.valueAsNumber)} />
      </div>
      <div className="wm-live-actions">{history.map((p, i) =>
        <button type="button" key={p.at} aria-pressed={index === i} onClick={() => move(i)}>{p.at} {p.event}</button>)}</div>
    </>}
  </div>
}
