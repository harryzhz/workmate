/** A host-issued, single-answer entry. Never accept a prebuilt URL from the model. */
export interface AppsEntry {
  readonly origin: string
  readonly id: string
}

export function appsLinks(entry: AppsEntry, mode?: 'preview') {
  const base = URL.parse(entry.origin)
  if (!base || !/^https?:$/.test(base.protocol) || base.username || base.password ||
      base.pathname !== '/' || base.search || base.hash || !/^[\w-]{32}$/.test(entry.id) ||
      /^(?:127\.|0\.0\.0\.0$|\[::(?:1|ffff:7f[\da-f]{2}:[\da-f]+)?\]$)|(?:^|\.)localhost\.?$/i.test(base.hostname)) {
    throw Error('Apps 需要可访问的根地址和有效的单题标识')
  }
  const apps = new URL('/workmate-apps', base.origin)
  apps.hash = mode === 'preview' ? 'preview.' + entry.id : entry.id
  return { apps: apps.href, sidebar: appsSidebarUrl(apps.href).href }
}

export function appsSidebarUrl(apps: string) {
  const link = new URL('https://applink.feishu.cn/client/web_url/open')
  link.searchParams.set('mode', 'sidebar-semi')
  link.searchParams.set('max_width', '900')
  link.searchParams.set('url', apps)
  return link
}

export function appsButton(entry: AppsEntry, mode?: 'preview') {
  const { apps, sidebar } = appsLinks(entry, mode)
  return {
    tag: 'button', text: { tag: 'plain_text', content: '打开 Apps' },
    type: 'primary_text', size: 'small',
    behaviors: [{ type: 'open_url', default_url: apps, pc_url: sidebar, ios_url: apps, android_url: apps }],
  }
}

// The SDK client is bound to one application. Never substitute the requested
// destination for a missing platform receipt.
export function appsReceiptScope(data: {
  chat_id?: string
  deleted?: boolean
  parent_id?: string
  sender?: { id_type?: string; id?: string; sender_type?: string }
} | undefined, larkAppId: string, chatId: string, parentId?: string) {
  if (!data || data.deleted || !data.chat_id || data.chat_id !== chatId ||
      (data.parent_id && data.parent_id !== parentId) ||
      (data.sender?.sender_type && !['app', 'bot'].includes(data.sender.sender_type)) ||
      (data.sender?.id_type === 'app_id' && data.sender.id !== larkAppId)) {
    throw Error('Apps 发送回执与原受众不一致')
  }
  return { larkAppId, chatId: data.chat_id }
}
