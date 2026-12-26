// The AppLink opens a document, never an authenticated console session. The
// fragment stays out of the HTTP navigation request and referrer.
export function livePost(origin: string, id: string, summary: string) {
  const base = new URL(origin)
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || !/^[\w-]{32}$/.test(id)) {
    throw Error('Invalid Live address')
  }
  const page = new URL('/workmate-live', base.origin)
  page.hash = id
  const link = new URL('https://applink.feishu.cn/client/web_url/open')
  link.searchParams.set('mode', 'sidebar-semi')
  link.searchParams.set('max_width', '900')
  link.searchParams.set('url', page.href)
  const brief = summary.replace(/\*\*([^*]+)\*\*/g, '$1').replace(/\s+/g, ' ').trim()
  const text = brief.length <= 140 ? brief : brief.slice(0, 139).replace(/[\uD800-\uDBFF]$/, '') + '…'
  return { zh_cn: { content: [
    [{ tag: 'text', text: text || 'WorkMate Live' }],
    [{ tag: 'a', text: '打开交互', href: link.href }],
  ] } }
}
