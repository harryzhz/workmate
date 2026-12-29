import { useLayoutEffect, useState } from 'react'
import { flushSync } from 'react-dom'
import { SandboxPage } from './SandboxPage.js'
import { observePreview, type PreviewState } from './sidebar-stream.js'

const messages = {
  connecting: '正在连接预览…',
  waiting: '正在生成预览…',
  offline: '网络已断开，将在联网后重新连接。',
  reconnecting: '连接中断，正在重新连接…',
  disconnected: '无法连接预览，请检查网络后从原会话的本题回复重新打开。',
  unavailable: '暂时无法打开预览，请稍后从原会话的本题回复重新打开。',
  commit: '终稿已就绪，请从原会话的本题回复打开交互页。',
  ended: '预览已结束。',
}

export function PreviewSidebar({ id }: { id: string }) {
  const valid = /^[\w-]{32}$/.test(id)
  const [state, show] = useState<PreviewState>(() => {
    if (!valid) return 'unavailable'
    return navigator.onLine === false ? 'offline' : 'connecting'
  })
  useLayoutEffect(() => {
    if (!valid) return
    return observePreview(id, next => {
      // An old iframe must not survive in the back/forward cache or a hidden tab.
      if (typeof next === 'string') flushSync(() => show(next))
      else show(next)
    })
  }, [id, valid])

  return <section className="wm-live wm-program wm-sandbox" aria-label="交互页预览">
    {typeof state === 'object'
      ? <div className="wm-program-view"><SandboxPage frame={state} /></div>
      : <p role="status">{messages[state]}</p>}
  </section>
}
