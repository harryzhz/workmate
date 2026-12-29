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
  const bootstrap = html.match(/<script nonce="([\w+/=]+)">([\s\S]*?)<\/script>/)
  const nonce = bootstrap?.[1]
  expect(nonce).toHaveLength(24)
  expect(csp.split('; ')).toEqual([
    "default-src 'none'", "script-src 'self' 'nonce-" + nonce + "'", "frame-src 'none'",
    "style-src 'unsafe-inline'", 'img-src data: blob:', 'font-src data:', "connect-src 'self'",
    "base-uri 'none'", "frame-ancestors 'none'", "form-action 'none'",
  ])
  expect(html).toContain('正在打开交互页')
  return { nonce, source: bootstrap![2]! }
}

it('uses a fresh bootstrap nonce per document while prohibiting other inline scripts and external frames', async () => {
  expect((await openShell()).nonce).not.toBe((await openShell()).nonce)
})

// Execute the actual GET shell with the external script held at the network boundary.
async function loadingShell(initial: string) {
  const { nonce, source } = await openShell()
  const location = new URL('https://example.org/workmate-live' + initial)
  const window = Object.assign(new EventTarget(), { navigation: { currentEntry: { key: 0 } } })
  const opening = { textContent: '正在打开交互页…' }
  type Script = { nonce: string; src: string; onload(): void; onerror(): void }
  const scripts: Script[] = []
  const addresses: string[] = []
  const document = {
    currentScript: { nonce },
    createElement: () => ({ remove() {} }),
    getElementById: () => opening,
    head: { append(script: Script) { scripts.push(script); addresses.push(location.hash) } },
  }
  const replaceState = vi.fn((_state, _title, url) => { location.href = new URL(url, location).href })
  const connect = runInNewContext(source + '\nconnectWorkMatePage', { document, history: { replaceState }, location, window })
  const render = vi.fn()
  connect(render)
  expect(render).not.toHaveBeenCalled()
  const fire = (type: string) => window.dispatchEvent(new Event(type))
  function visit(hash: string) {
    window.navigation.currentEntry.key++
    location.hash = hash
    fire('popstate')
    fire('hashchange')
    return location.hash
  }
  function finish(success: boolean) {
    const script = scripts.at(-1)!
    document.currentScript = script
    if (success) {
      connect(render)
      connect(render)
      script.onload()
    } else script.onerror()
  }
  return { render, scripts, addresses, replaceState, opening, nonce, location, visit, fire, finish }
}

const answer = 'a'.repeat(32)
const card = (key: string) => '#preview.' + key.repeat(32)

it('clears each temporary address before the client runs and consumes only the latest card once', async () => {
  const h = await loadingShell(card('a'))
  expect(h.addresses).toEqual([''])
  expect(h.scripts[0]).toMatchObject({ nonce: h.nonce, src: '/workmate-live?client' })
  expect(h.visit(card('b'))).toBe('')
  expect(h.visit('#' + answer + '~temporary')).toBe('#' + answer)
  expect(h.visit(card('c'))).toBe('')
  expect(h.replaceState.mock.calls.map(([state, , path]) => [state, path])).toEqual([
    [null, '/workmate-live'], [null, '/workmate-live'], [null, '/workmate-live#' + answer], [null, '/workmate-live'],
  ])
  h.fire('popstate')
  h.fire('hashchange')
  h.finish(true)
  h.fire('pageshow')
  expect(h.render).toHaveBeenCalledExactlyOnceWith(card('c').slice(1))
  h.visit('')
  h.visit('')
  h.visit('#' + answer)
  expect(h.render.mock.calls.slice(1)).toEqual([[''], [''], [answer]])
  h.visit(card('c'))
  expect(h.render.mock.calls.at(-1)).toEqual([card('c').slice(1)])
  expect(h.scripts).toHaveLength(1)
})

it.each([true, false])('discards pending grants across history navigation (download succeeds: %s)', async success => {
  const h = await loadingShell(card('a'))
  h.visit(card('b'))
  h.visit('')
  h.finish(success)
  h.visit('')
  expect(h.render.mock.calls).toEqual(success ? [[''], ['']] : [])
  expect(h.scripts).toHaveLength(1)
  if (!success) expect(h.opening.textContent).toContain('原会话')
  h.visit(card('a'))
  if (!success) {
    expect(h.opening.textContent).toContain('正在打开')
    expect(h.addresses).toEqual(['', ''])
    h.visit(card('b'))
    h.finish(true)
  }
  expect(h.render.mock.calls.at(-1)).toEqual([card(success ? 'a' : 'b').slice(1)])
})

it.each(['before', 'during', 'after'])('never resumes a temporary entry when leaving %s client registration', async phase => {
  const h = await loadingShell('#' + answer + '~temporary')
  expect(h.addresses).toEqual(['#' + answer])
  if (phase === 'after') h.finish(true)
  h.fire('pagehide')
  if (phase === 'during') h.finish(true)
  expect(h.render.mock.calls).toEqual(phase === 'after' ? [[answer + '~temporary'], []] : [])
  h.fire('pageshow')
  if (phase === 'before') h.finish(true)
  expect(h.render.mock.calls.at(-1)).toEqual([answer])
  expect(h.scripts).toHaveLength(1)
})

it('keeps the public answer address refreshable after a failed script download', async () => {
  const h = await loadingShell('#' + answer)
  h.finish(false)
  expect(h.location.hash).toBe('#' + answer)
  expect(h.opening.textContent).toContain('刷新重试')
  expect(h.scripts).toHaveLength(1)
  expect(h.render).not.toHaveBeenCalled()
})

it('drops the pending card if the downloaded client never registers', async () => {
  const h = await loadingShell(card('a'))
  h.scripts[0]!.onload()
  expect(h.opening.textContent).toContain('原会话')
  h.visit('')
  expect(h.scripts).toHaveLength(1)
  h.visit(card('b'))
  h.finish(true)
  expect(h.render).toHaveBeenCalledExactlyOnceWith(card('b').slice(1))
})

it('ignores an old preview fragment even if a restored document reports it again', async () => {
  const h = await loadingShell(card('a'))
  h.fire('pagehide')
  h.location.hash = card('a')
  h.fire('pageshow')
  h.finish(true)
  expect(h.render).toHaveBeenCalledExactlyOnceWith('')
  expect(h.location.hash).toBe('')
})
