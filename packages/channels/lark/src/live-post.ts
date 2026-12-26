import { publicReply } from '@workmate/live'
import { redactSecretsAndPiiPreservingWhitespace } from './cards.js'
import { buildLarkPostPayload, DEFAULT_LARK_POST_CHUNK_MAX_BYTES, splitLarkPostMarkdownChunks } from './markdown.js'

// Strip private fields before splitting. A credential may straddle a post boundary.
export function liveReplyText(raw: string) {
  const visible = publicReply(raw).replace(/https?:\/\/[^\s<>"')]+/gi, url => {
    let target = url
    try {
      // An AppLink can wrap a second, percent-encoded URL.
      target = decodeURIComponent(url)
      if (/%[0-9a-f]{2}/i.test(target)) target = decodeURIComponent(target)
    } catch {
      return '[链接已隐藏]'
    }
    return /\/workmate-live\b|\/api\/workmate\/|\/sessions?\/|[?&#](?:token|ticket|launchToken|access_token|session(?:_?id)?|secret|api[_-]?key)=|^https?:\/\/[^/]*@/i.test(target)
      ? '[链接已隐藏]' : url
  })
  return redactSecretsAndPiiPreservingWhitespace(visible)
    .replace(/\b(?:launchToken|ticket|session[_-]?id|access_token)\s*["']?\s*[:=]\s*["']?[^\s"'&`]+/gi, '[已隐藏]')
    .replace(/\bv2\.\d{9,12}\.[\w-]{43}(?![\w-])/g, '[已隐藏]')
    .replace(/(?:\/(?:Users|home)\/|[a-z]:\\Users\\)[^\s"'<>\x60]+/gi, '[路径已隐藏]')
    .replace(/\b(?:cli|ou|oc|om|on|omt)_[a-zA-Z0-9_-]{8,}\b/g, '[标识已隐藏]')
}

// The AppLink opens a document, never an authenticated console session. The
// fragment stays out of the HTTP navigation request and referrer.
export function livePost(origin: string, id: string, markdown: string, ticket?: string) {
  const base = new URL(origin)
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || !/^[\w-]{32}$/.test(id)) {
    throw Error('Invalid Live address')
  }
  const page = new URL('/workmate-live', base.origin)
  page.hash = ticket ? id + '~' + ticket : id
  const link = new URL('https://applink.feishu.cn/client/web_url/open')
  link.searchParams.set('mode', 'sidebar-semi')
  link.searchParams.set('max_width', '900')
  link.searchParams.set('url', page.href)
  const post = buildLarkPostPayload(markdown || 'WorkMate Live')
  post.zh_cn.content.push([{ tag: 'hr' }], [
    { tag: 'a', text: '打开 Live 交互', href: link.href, style: ['bold'] },
    { tag: 'text', text: ticket ? '  ·  限时跟随本话题（转发后同样有效）' : '  ·  仅本题' },
  ])
  return post
}

// Check the rendered JSON too. Escapes, native emoji and the AppLink can make
// a short Markdown chunk substantially larger on the wire.
export function liveReplyParts(text: string, link?: { origin: string; id: string; ticket?: string }) {
  const parts: { markdown: string; post: Record<string, unknown> }[] = []
  function append(markdown: string, last: boolean) {
    const post = last && link ? livePost(link.origin, link.id, markdown, link.ticket) : buildLarkPostPayload(markdown)
    const bytes = Buffer.byteLength(JSON.stringify(post))
    if (bytes <= DEFAULT_LARK_POST_CHUNK_MAX_BYTES) {
      parts.push({ markdown, post })
      return
    }
    const chunks = splitLarkPostMarkdownChunks(markdown, Math.floor(Buffer.byteLength(markdown) / 2))
    if (chunks.length < 2) throw Error('Live post exceeds the delivery limit')
    chunks.forEach((chunk, i) => append(chunk, last && i === chunks.length - 1))
  }
  const chunks = splitLarkPostMarkdownChunks(text)
  chunks.forEach((chunk, i) => append(chunk, i === chunks.length - 1))
  return parts
}
