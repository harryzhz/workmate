// Moving from a sandbox back to the host menu fires a window focus event even
// though the tab never lost focus. A local click must not trigger a server read.
export function onWindowReturn(refresh: () => void) {
  let local: ReturnType<typeof setTimeout> | undefined
  const pointer = (event: PointerEvent) => {
    if (!document.hasFocus?.()) return
    const guest = '.wm-sandbox iframe'
    if (!document.activeElement?.matches(guest) && !(event.target as Element)?.matches?.(guest)) return
    clearTimeout(local)
    local = setTimeout(() => { local = undefined }, 0)
  }
  const focus = () => { if (local === undefined) refresh() }
  window.addEventListener('pointerdown', pointer, true)
  window.addEventListener('focus', focus)
  return () => {
    clearTimeout(local)
    window.removeEventListener('pointerdown', pointer, true)
    window.removeEventListener('focus', focus)
  }
}
