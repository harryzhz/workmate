import { useState, type ReactNode } from 'react'
import { useAppsAnswer, type AppsRequest } from './answer.js'
import { SandboxApps } from './SandboxApps.js'

export function AppsView({ request, sidebarActions }: { request: AppsRequest; sidebarActions?: ReactNode }) {
  const { state, container, retry } = useAppsAnswer(request)
  const [reset, setReset] = useState(0)
  const final = state?.kind === 'ready'
  const pending = state?.kind === 'pending'
  const key = pending || final ? JSON.stringify([state.generation, reset]) : undefined
  return <section className="wm-apps wm-sandbox" ref={container} aria-label="WorkMate Apps">
    <div className="wm-apps-row">
      {state?.kind === 'error' ? <>
        <small role="status">{state.message}</small>
        {state.retry && <button type="button" onClick={retry}>重试</button>}
      </> : <>
        <span className="wm-apps-label" role="status">
          {pending ? '正在生成 Apps…' : final ? 'WorkMate Apps' : '正在加载 Apps…'}
        </span>
        {final && <div className="wm-apps-tools">
          <button type="button" onClick={() => setReset(n => n + 1)}>重置</button>
          {sidebarActions}
        </div>}
      </>}
    </div>
    {(final || (pending && state.frame)) && <div className="wm-apps-view">
      {final ? <SandboxApps key={key} html={state.html} /> : <SandboxApps key={key} frame={state.frame!} />}
    </div>}
  </section>
}
