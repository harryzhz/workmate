/** A host-issued, single-answer entry. Never accept a prebuilt URL from the model. */
export interface PageEntry {
  readonly origin: string
  readonly id: string
}

export function pageLinks(entry: PageEntry) {
  const base = URL.parse(entry.origin)
  if (!base || !/^https?:$/.test(base.protocol) || base.username || base.password ||
      base.pathname !== '/' || base.search || base.hash || !/^[\w-]{32}$/.test(entry.id) ||
      /^(?:127\.|0\.0\.0\.0$|\[::(?:1|ffff:7f[\da-f]{2}:[\da-f]+)?\]$)|(?:^|\.)localhost\.?$/i.test(base.hostname)) {
    throw Error('交互页需要可访问的根地址和有效的单题标识')
  }
  const page = new URL('/workmate-live', base.origin)
  page.hash = entry.id
  const link = new URL('https://applink.feishu.cn/client/web_url/open')
  link.searchParams.set('mode', 'sidebar-semi')
  link.searchParams.set('max_width', '900')
  link.searchParams.set('url', page.href)
  return { page: page.href, sidebar: link.href }
}

export function pageButton(entry: PageEntry) {
  const { page, sidebar } = pageLinks(entry)
  return {
    tag: 'button', text: { tag: 'plain_text', content: '打开交互页' },
    type: 'primary_text', size: 'small',
    behaviors: [{ type: 'open_url', default_url: page, pc_url: sidebar, ios_url: page, android_url: page }],
  }
}

// The SDK client is bound to one application. Never substitute the requested
// destination for a missing platform receipt.
export function pageReceiptScope(data: {
  chat_id?: string
  deleted?: boolean
  sender?: { id_type?: string; id?: string }
} | undefined, larkAppId: string, chatId: string) {
  if (!data || data.deleted || !data.chat_id || data.chat_id !== chatId ||
      (data.sender?.id_type === 'app_id' && data.sender.id !== larkAppId)) {
    throw Error('交互页发送回执与原受众不一致')
  }
  return { larkAppId, chatId: data.chat_id }
}
