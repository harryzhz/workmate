import { useCallback, useState } from 'react'
import type { AppsResponse } from '@workmate/apps'
import { AppsView } from './AppsView.js'
import { APPS_PATH, appsPost } from './sidebar-request.js'

function CopyAnswer({ id }: { id: string }) {
  const [label, setLabel] = useState('复制本题链接')
  const [url, setUrl] = useState('')
  async function copy() {
    const link = location.origin + APPS_PATH + '#' + id
    try {
      await navigator.clipboard.writeText(link)
      setLabel('本题链接已复制')
    } catch {
      // Non-secure LAN deployments may not offer the clipboard API.
      setUrl(link)
      setLabel('请手动复制')
    }
  }
  return <>
    <button type="button" onClick={copy}>{label}</button>
    {url && <input readOnly aria-label="仅本题链接" value={url} onFocus={e => e.target.select()} />}
  </>
}

export function Sidebar({ id }: { id: string }) {
  const request = useCallback(async (body: object, signal: AbortSignal): Promise<AppsResponse> => {
    const response = await fetch(APPS_PATH, appsPost({ ...body, id }, signal))
    if ([401, 403, 410].includes(response.status)) return { unavailable: true }
    if (!response.ok || response.redirected) throw Error('无法加载 Apps')
    const result: AppsResponse = await response.json()
    // A single-answer capability must never enter the owner preview protocol.
    return result.pending || result.draft ? { unavailable: true } : result
  }, [id])
  return <AppsView request={request} sidebarActions={<CopyAnswer id={id} />} />
}
