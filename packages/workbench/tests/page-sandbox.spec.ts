import type { IncomingMessage, ServerResponse } from 'node:http'
import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'
import { MAX_PAGE_BYTES } from '@workmate/live'
import { validatePage } from '../src/live/page-sandbox.js'
import { serveLivePage } from '../src/routes/live-page.js'

const button = '<button>绘图</button>'
const script = (source: string) => button + '<script>' + source + '</script>'

describe('page publication', () => {
  it('accepts exactly 48 KiB of UTF-8, counting markup and multibyte characters', () => {
    const raw = button.padEnd(MAX_PAGE_BYTES - (Buffer.byteLength(button) - button.length))
    expect(validatePage(raw)).toBe(raw)
    expect(validatePage(raw + ' ')).toBeUndefined()
    expect(validatePage(raw.trimEnd() + '页'.repeat(17_000))).toBeUndefined()
  })

  it.each([
    '', ' \n', 'text only', 'function view(){return <div>old</div>}', '<script>1</script>',
    '<!-- no visible elements -->', '<style>div{margin:0}</style>', '<div>\u0000</div>',
    '<div>\u0007</div>', '<div>\ud800</div>', '<div>&#0;</div>', '<div>&#x7f;</div>',
    '<div>'.repeat(80), '<div>'.repeat(5000), '<div title="broken>', '<div id="x" id="y">a</div>',
    script('let n = ;'), script('('.repeat(16384)), script('1') + '<script>2</script>',
  ])('rejects an empty, invalid, legacy or excessively nested input %#', raw => {
    expect(validatePage(raw)).toBeUndefined()
  })

  it.each([
    '<meta http-equiv="content-security-policy" content="default-src *">',
    '<MeTa HTTP-EQUIV=refresh content="0;/elsewhere">', '<base href="/">',
    '<iframe srcdoc="test"></iframe>', '<embed>', '<object></object>', '<form></form>',
    '<link rel=stylesheet href=style.css>', '<link rel=preload>', '<link rel=dns-prefetch>',
    '<link rel=modulepreload>', '<link rel=preconnect>', '<link rel=prefetch>', '<a href="/other">x</a>',
    '<button onclick="run()">x</button>', '<input type="file">', '<input formaction="/post">',
    '<img src="/local">', '<img srcset="a 1x">', '<script src="/local"></script>',
    '<script type=module>1</script>', '<template><script>1</script></template>',
    '<svg><script>1</script></svg>', '<svg><use href="other.svg#x"/></svg>',
    '<svg><foreignObject></foreignObject></svg>', '<svg><animate attributeName="href"/></svg>',
    '<svg><path fill="url(//example.invalid)"/></svg>', '<div title="https&#58;//example.invalid"></div>',
    '<style>@import "local.css";</style>', '<style>div{background:url(/a)}</style>',
    '<style>p{background:image-set("a" 1x)}</style>', '<style>@im/**/port "x"</style>',
    '<div style="background:u\\72l(asset)">x</div>', '<div style="background:URL(&quot;x&quot;)"></div>',
  ])('rejects forbidden markup and resource hints %#', markup => {
    expect(validatePage(button + markup)).toBeUndefined()
  })

  it.each(['http://', 'https://', '//', 'ws:', 'wss:', 'file:', 'ftp:', 'javascript:', 'vbscript:'])(
    'rejects %s in attributes, CSS and script data', protocol => {
      const url = protocol + 'example.invalid'
      for (const raw of ['<p data-value="' + url + '">text</p>', '<style>p{color:' + url + '}</style>' + button,
        script('const url = "' + url + '"')]) expect(validatePage(raw)).toBeUndefined()
    })

  it.each([
    'fetch("/")', 'new XMLHttpRequest()', 'new WebSocket("/")', 'new EventSource("/")',
    'navigator.sendBeacon("/")', 'window.open("/")', 'top.location = "/"', 'parent.location = "/"',
    'document.domain = "example.invalid"', 'importScripts("/")', 'new Worker("/")', 'new SharedWorker("/")',
    'navigator.serviceWorker', 'globalThis', 'document.cookie', 'localStorage', 'new RTCPeerConnection()',
    'new Image()', 'postMessage(1)', 'import("./x")', 'window["fetch"]("/")', 'f\\u0065tch("/")',
    'document.baseURI', 'document.referrer', 'document.querySelector("input").type="file"',
    'document.querySelector("input").files', 'window["fe"+"tch"]("/")',
    'document.write("x")', 'document.body.innerHTML = ""', 'document.createElement("link")',
    'document.createElementNS("x","script")', 'document.body.setAttribute("onclick","x")',
    'const {constructor: c} = {}', 'eval("1")', 'Function("return 1")()', 'const __wmStep=()=>{}',
    'const url="h\\u0074tps:\\u002f\\u002fexample.invalid"', 'queueMicrotask(()=>{})',
  ])('rejects executable network, navigation and dynamic-code capabilities %#', source => {
    expect(validatePage(script(source))).toBeUndefined()
  })

  it('rejects synthetic credentials, identifiers, encoded text and private paths', () => {
    const identifiers = ['cli', 'ou', 'oc', 'om', 'on'].map(prefix => prefix + '_synthetic')
    for (const value of [...identifiers, 'launchToken', 'launch&#84;oken', 'token=dummy', 'api_key=dummy',
      'Bearer ' + 'a'.repeat(24), 'sk-' + 'x'.repeat(20), '/' + 'Users' + '/sample/path',
      '路径：/' + 'home' + '/demo/data', 'C:' + '\\Users' + '\\sample', 'ticket=dummy', 'access_token=dummy']) {
      expect(validatePage('<span>' + value + '</span>')).toBeUndefined()
    }
  })

  it('admits embedded raster data while refusing remote images and executable SVG data', () => {
    const image = (src: string) => '<img alt="像素" src="' + src + '">'
    const pixel = image('data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==')
    expect(validatePage(pixel)).toBe(pixel)
    for (const src of ['https://example.invalid/image.png', '//example.invalid/img', '/img', 'data:image/svg+xml;base64,AA==']) {
      expect(validatePage(image(src))).toBeUndefined()
    }
  })

  it('keeps local canvas, inline SVG paint references, arrays and controls without evaluating the script', () => {
    expect(validatePage(script('const button_label = document.body.getBoundingClientRect().top'))).toBeTruthy()
    const html = '<!doctype html><html><head><style>button{color:var(--wm-accent)}</style></head>' +
      '<body><svg><defs><linearGradient id="g"><stop offset="1"/></linearGradient></defs>' +
      '<rect fill="url(#g)"/></svg><canvas></canvas>' +
      script('const draw=()=>{const ctx=document.querySelector("canvas").getContext("2d");' +
        'for(let x=0;x<2;x++)ctx.fillRect(x,[1,2][x],2,2)};window.addEventListener("wm:themechange",draw);' +
        'throw new Error("static validation only")') + '</body></html>'
    expect(validatePage(html)).toBe(html)
  })
})

async function openShell() {
  const req = { headers: { host: 'example.org' }, method: 'GET', url: '/workmate-live' } as IncomingMessage
  let csp = ''
  let html = ''
  const res = {
    writeHead(status: number, headers: Record<string, string>) {
      expect(status).toBe(200)
      csp = headers['content-security-policy']!
    },
    end(body: string) { html = body },
  } as unknown as ServerResponse
  await serveLivePage(req, res, { origins: ['https://example.org'], service: {} as never, read: async () => ({}) })
  const nonce = html.match(/<script nonce="([\w+/=]+)" src="\/workmate-live\?client">/)?.[1]
  expect(nonce).toHaveLength(24)
  expect(csp.split('; ')).toEqual([
    "default-src 'none'", "script-src 'self' 'nonce-" + nonce + "'", "frame-src 'none'",
    "style-src 'unsafe-inline'", 'img-src data: blob:', 'font-src data:', "connect-src 'self'",
    "base-uri 'none'", "frame-ancestors 'none'", "form-action 'none'",
  ])
  const fallback = html.match(/<script nonce="([\w+/=]+)">([\s\S]*?)<\/script>/)
  expect(fallback?.[1]).toBe(nonce)
  expect(html).toContain('正在打开交互页')
  return { nonce, fallback: fallback![2]! }
}

it('uses a fresh bootstrap nonce per document while prohibiting other inline scripts and external frames', async () => {
  expect((await openShell()).nonce).not.toBe((await openShell()).nonce)
})

it.each(['#preview.draft', '#answer~follow', '#answer'])('handles a failed client load for %s without replaying it', async hash => {
  const { fallback } = await openShell()
  const opening = { textContent: '' }
  const reload = vi.fn()
  const location = { hash, pathname: '/workmate-live', reload }
  const replaceState = vi.fn(() => { location.hash = '' })
  const window = new EventTarget()
  const context = { window, history: { replaceState }, location }
  runInNewContext(fallback, { ...context, document: { getElementById: () => null } })
  expect(replaceState).not.toHaveBeenCalled()
  runInNewContext(fallback, { ...context, document: { getElementById: () => opening } })
  expect(opening.textContent).toContain(hash === '#answer' ? '刷新重试' : '原会话')
  if (hash === '#answer') expect(replaceState).not.toHaveBeenCalled()
  else expect(replaceState).toHaveBeenCalledExactlyOnceWith(null, '', location.pathname)
  expect(reload).not.toHaveBeenCalled()
  location.hash = '#preview.new'
  window.dispatchEvent(new Event('hashchange'))
  expect(reload).toHaveBeenCalledOnce()
})
