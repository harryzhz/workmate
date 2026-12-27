import { useLayoutEffect, useState } from 'react'
import { flushSync } from 'react-dom'
import { SandboxPage } from './SandboxPage.js'
import { observePreview, type PreviewState } from './sidebar-stream.js'

export function PreviewSidebar({ id }: { id: string }) {
  const valid = /^[\w-]{32}$/.test(id)
  const [state, show] = useState<PreviewState>(valid ? 'waiting' : 'ended')
  useLayoutEffect(() => {
    if (!valid) return
    return observePreview(id, next => {
      // An old iframe must not survive in the back/forward cache or a hidden tab.
      if (typeof next === 'string') flushSync(() => show(next))
      else show(next)
    })
  }, [id, valid])

  return <section className="wm-live wm-program wm-sandbox" aria-label="交互页预览">
    <div className="wm-program-view">
      {typeof state === 'object' ? <SandboxPage frame={state} />
        : state === 'waiting' ? <span className="wm-stream-pulse" role="status" aria-label="正在生成" />
        : <small role="status">{state === 'commit' ? '请从原会话的本题回复打开交互页。' : '预览已结束。'}</small>}
    </div>
  </section>
}
