import { describe, expect, it } from 'vitest'
import { MAX_APPS_BYTES } from '../src/index.js'
import { isAppsPublic } from '../src/apps-privacy.js'
import { checkApps, compileApps } from '../src/sandbox.js'
import { compileStreamingApps } from '../src/stream-apps.js'

const button = '<button>选择</button><output>起点</output>'
const toggle = 'document.querySelector("button").addEventListener("click",()=>document.querySelector("output").textContent="终点")'
const script = (code: string) => '<script>' + code + '</script>'
const good = button + script(toggle)
const namespace = 'xmlns="http://www.w3.org/2000/svg"'
const svg = '<svg ' + namespace + ' viewBox="0 0 12 12"><circle r="4"/></svg>'
const css = '<style>/* 图例 */button { /* spacing */ padding:1em }</style>'
const problem = css + svg + button + script('const top=20;document.body.style.paddingTop=top+"px";' + toggle)

describe('Apps preflight and publication', () => {
  it('allows a literal inline marker for dynamic status while keeping tag selection static', () => {
    expect(checkApps(button + script('document.body.append(document.createElement("i"));' + toggle)).ok).toBe(true)
    for (const source of ['const tag="i";document.createElement(tag)', 'document.createElement("script")',
      'document.createElement("iframe")', 'document.createElement("button").type="button"']) {
      expect(checkApps(button + script(source + ';' + toggle))).toEqual({ ok: false, reason: 'unsafe', detail: 'restricted-script' })
    }
  })

  it('does not change approved source or expose diagnostics to the executable page', () => {
    expect(checkApps(good)).toEqual({ ok: true, source: good, repairs: [], apps: compileApps(good, isAppsPublic) })
  })

  it('corrects only source ranges proven by the HTML, CSS and JavaScript parsers, then revalidates', () => {
    const raw = problem.replace('const top', 'const label="top";/* top */const top')
      .replace('top+"px"', 'top+document.body.getBoundingClientRect().top+"px"')
    expect(compileApps(raw, isAppsPublic)).toBeUndefined()
    const result = checkApps(raw)
    if (!result.ok) throw new Error(result.reason)
    expect(result.repairs).toEqual(['style-comment', 'svg-namespace', 'local-top'])
    expect(result.source).toContain('const label="top";/* top */const y0_=20')
    expect(result.source).toContain('y0_+document.body.getBoundingClientRect().top+"px"')
    expect(result.source).toContain('button {  padding:1em }')
    expect(result.source).not.toContain(namespace)
    expect(result.apps).toEqual(compileApps(result.source, isAppsPublic))
    expect(checkApps(result.source)).toEqual({ ...result, repairs: [] })
    expect(checkApps(raw, value => !value.includes('y0_'))).toEqual({ ok: false, reason: 'privacy' })
  })

  it('only repairs final candidates and keeps the approved preview script-free', () => {
    expect(compileStreamingApps(problem)).toEqual({ kind: 'rejected' })
    const result = checkApps(problem)
    if (!result.ok) throw new Error(result.reason)
    const frame = compileStreamingApps(result.source)
    expect(frame?.kind).toBe('streaming')
    expect(JSON.stringify(frame)).not.toMatch(/<script|y0_|addEventListener|终点/)
  })

  it.each([
    ['empty', '<main></main>'],
    ['empty', '<canvas width="50" height="30">后备文案</canvas>'],
    ['empty', '<main hidden>不可见</main>'],
    ['empty', '<style>button{color:inherit}</style>'],
    ['inactive', '<p>仅有说明</p>'],
    ['inactive', button],
    ['inactive', '<style>button:hover{color:red}button:focus{outline:solid}</style>' + button],
    ['inactive', '<style>input:checked ~ p{opacity:0}</style>' + button],
    ['empty', '<style>main:hover{color:red}</style><main></main>'],
    ['empty', '<canvas></canvas>' + script('const c=document.querySelector("canvas");c.onclick=()=>c.getContext("2d").fillRect(0,0,4,4)')],
    ['empty', '<canvas></canvas>' + script('const c=document.querySelector("canvas");const draw=()=>c.getContext("2d").fillRect(0,0,4,4);c.onclick=draw')],
    ['empty', '<canvas></canvas>' + script('const c=document.querySelector("canvas");const draw=()=>c.getContext("2d").fillRect(0,0,4,4);window.addEventListener("resize",draw)')],
    ['inactive', button + script('const label="addEventListener"')],
    ['inactive', button + script('document.querySelector("button").onclick=()=>{}')],
    ['inactive', button + script('addEventListener("resize",()=>document.body.textContent="变化")')],
    ['inactive', '<canvas></canvas>' + script('document.querySelector("canvas").getContext("2d").fillRect(0,0,1,1)')],
    ['syntax', button + script('let number = ')],
    ['syntax', good + '<section>缺少结束标签'],
    ['syntax', good + '<button id="a" id="b">两个字段</button>'],
    ['syntax', svg + good + '<div>'],
    ['unsafe', '<iframe></iframe>' + good],
    ['unsafe', problem + '<img src="https://example.invalid/pixel">'],
    ['unsafe', css + button + script(toggle + ';fetch("/")')],
    ['privacy', '<p>launch&#84;oken</p>' + good],
    ['privacy', svg + '<p>launch&#84;oken</p>' + good],
    ['privacy', css + button + script(toggle + ';const x="launch\\u0054oken"')],
    ['privacy', '<style>/* launchToken */</style>' + good],
    ['oversize', problem.padEnd(MAX_APPS_BYTES + 1)],
  ])('classifies a failed candidate without returning its source [%#]', (reason, source) => {
    const result = checkApps(source, () => true)
    expect(result).toMatchObject({ ok: false, reason })
    expect(Object.keys(result).every(key => ['ok', 'reason', 'detail'].includes(key))).toBe(true)
  })

  it.each([
    ['unsupported-tag', '<blockquote>引用文本</blockquote>' + good],
    ['unsupported-tag', '<dialog>任务详情</dialog>' + good],
    ['unsupported-attribute', '<button onclick="go()">操作</button>'],
    ['restricted-style', '<style>p{background:url(/image)}</style>' + good],
    ['restricted-script', button + script('const action=document.querySelector("button");' + toggle)],
    ['restricted-script', button + script('const input=document.createElement("input");input.type="range";' + toggle)],
  ])('points to the failed policy without disclosing its input [%#]', (detail, source) => {
    expect(checkApps(source)).toEqual({ ok: false, reason: 'unsafe', detail })
  })

  it('checks both the original and the corrected byte budget', () => {
    const prefix = button + script('const top=20;' + toggle)
    const exact = prefix + ' '.repeat(MAX_APPS_BYTES - Buffer.byteLength(prefix))
    expect(checkApps(exact)).toMatchObject({ ok: true, repairs: ['local-top'] })
    expect(checkApps(exact + ' ')).toEqual({ ok: false, reason: 'oversize' })
  })

  it.each([
    '<style>@im/**/port "theme"</style>',
    '<style>button{color:r/* test */ed}</style>',
    '<style>button{color:red}/* unfinished</style>',
    '<style>button::before{content:"/* note */"}</style>',
    '<style>/* https://example.invalid */button{color:red}</style>',
    '<p ' + namespace + '>文字</p>',
    '<svg xmlns="https://www.w3.org/2000/svg"></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg?x"></svg>',
    '<svg xmlns:xlink="http://www.w3.org/1999/xlink"></svg>',
    '<svg ' + namespace + ' onload="action()"></svg>',
  ])('does not turn ambiguous or unsafe markup into an executable page [%#]', prefix => {
    expect(checkApps(prefix + good).ok).toBe(false)
  })

  it.each([
    'top.location="/"', 'const p=top', 'let top=1', 'const top=window',
    'const top=1;const data={top}', 'const top=1;const y0_=2',
    'const top=1;function f(top){return top}', 'const top=1;top++',
    'const top=1;window.top', 'const top=1;const p=window["top"]',
  ])('does not rename global access, shadowed bindings, or ambiguous uses [%#]', code => {
    expect(checkApps(button + script(code + ';' + toggle))).toEqual({ ok: false, reason: 'unsafe', detail: 'restricted-script' })
  })

  it.each([
    '<style>input:checked + p{display:none}</style><input type="checkbox"><p>对照</p>',
    '<style>button:focus ~ p{opacity:1}</style>' + button + '<p>细节</p>',
    button + script('document.addEventListener("click",e=>e.target.textContent="选择")'),
    button + script('const listen=(ev,fn)=>addEventListener(ev,fn);listen("keydown",()=>document.body.textContent="完成")'),
    '<main></main>' + script('const root=document.querySelector("main");root.textContent="主图";root.onclick=()=>root.textContent="细节"'),
    '<canvas></canvas>' + script('const c=document.querySelector("canvas");const draw=()=>c.getContext("2d").fillRect(0,0,4,4);c.onpointerdown=draw;draw()'),
    '<canvas></canvas>' + script('const c=document.querySelector("canvas");const draw=()=>c.getContext("2d").fillRect(0,0,4,4);c.onpointerdown=draw;requestAnimationFrame(draw)'),
  ])('keeps CSS, delegated and script-rendered interactions eligible [%#]', source => {
    expect(checkApps(source)).toMatchObject({ ok: true, source, repairs: [] })
  })
})
