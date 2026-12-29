// Runs before requesting the client. Never hand a credential to the DOM,
// history state, an event payload or another document.
export const PAGE_BOOTSTRAP = String.raw`
const connectWorkMatePage = (() => {
  const nonce = document.currentScript.nonce
  const loading = document.getElementById('opening').textContent
  let client, render, pending, cleanHash, entryKey
  let away = false

  function unavailable() {
    pending = undefined
    document.getElementById('opening').textContent = location.hash
      ? '交互页未能加载，请刷新重试。'
      : '交互页未能加载，请从原会话的本题回复重新打开。'
  }

  function load() {
    document.getElementById('opening').textContent = loading
    const script = client = document.createElement('script')
    script.nonce = nonce
    script.src = '/workmate-live?client'
    script.onload = script.onerror = () => {
      script.remove()
      client = undefined
      if (!render) unavailable()
    }
    document.head.append(script)
  }

  function navigate(event) {
    const hash = location.hash
    const restoring = event?.type === 'pageshow'
    // A popstate can be followed by hashchange for the same entry. Two
    // different scrubbed entries can also share the very same empty URL.
    const key = window.navigation?.currentEntry?.key
    const duplicate = event?.type === 'hashchange' || (key && key === entryKey)
    if (!restoring && hash === cleanHash && duplicate) return
    if (hash.startsWith('#preview.') || hash.includes('~')) {
      const answer = hash.split('~', 1)[0]
      history.replaceState(null, '', location.pathname + (/^#[\w-]{32}$/.test(answer) ? answer : ''))
    }
    cleanHash = location.hash
    entryKey = window.navigation?.currentEntry?.key
    if (away) return
    // Restoration may read a single answer but can never authorize a preview or follow.
    const next = (restoring ? cleanHash : hash).slice(1)
    if (render) return render(next)
    pending = next
    // A fresh card may open in the same document after a failed download.
    if (client) return
    if (event && !next) return unavailable()
    load()
  }

  window.addEventListener('popstate', navigate)
  window.addEventListener('hashchange', navigate)
  window.addEventListener('pagehide', () => {
    away = true
    pending = undefined
    render?.()
  })
  window.addEventListener('pageshow', event => {
    if (!away) return
    away = false
    navigate(event)
  })
  navigate()
  return mount => {
    if (!client || document.currentScript !== client || render) return
    render = mount
    const hash = pending
    pending = undefined
    if (!away) render(hash)
  }
})()
`
