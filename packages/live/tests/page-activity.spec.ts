import { describe, expect, it } from 'vitest'
import { checkPage } from '../src/sandbox.js'

const area = '<label>面积<input type="range" min="10" max="90" value="25"></label><canvas width="100" height="40"></canvas>'
const canvas = '<canvas width="160" height="80"></canvas>'
const buffer = 'const buffer=document.createElement("canvas"),pen=buffer.getContext("2d");pen.fillRect(0,0,10,10);'
const copy = 'ctx.drawImage(buffer,0,0)'
const buttons = '<button>增量</button><output>0</output>'
const script = (code: string) => '<script>' + code + '</script>'
const controls = 'const s=document.querySelector("input"),el=document.querySelector("canvas"),ctx=el.getContext("2d");'
const draw = 'ctx.clearRect(0,0,100,40);ctx.fillRect(0,0,Number(s.value),40)'
const bar = (code: string) => area + script(controls + code)
const onInput = 'function draw(){' + draw + '}s.addEventListener("input",draw);'
const onClick = 'function paint(){ctx.fillRect(0,0,el.width,50)}el.addEventListener("click",paint);'
const bare = (code: string) => canvas + script(controls + onClick + code)
const button = (code: string) => buttons + script('const b=document.querySelector("button"),o=document.querySelector("output");' + code)
const update = 'o.textContent=String(Number(o.textContent)+1)'
const create = 'const child=document.createElement("button");child.textContent="前进";'
const listen = 'child.addEventListener("click",()=>{' + update + '});'
const group = 'const box=document.createElement("div");'
const bind = 'b.addEventListener("click",run)'
const setup = 'function connect(){' + bind + '}'
const action = 'const run=()=>{' + update + '};'

describe('new page startup paths', () => {
  it.each([
    ['object method', bar('const chart={draw(){' + draw + '}};s.addEventListener("input",()=>chart.draw());chart.draw()')],
    ['explicit handler call', bar('s.oninput=()=>{' + draw + '};s.oninput()')],
    ['named renderer', bar(onInput + 'draw()')],
    ['draw on load and click', bare('paint()')],
    ['method calls a helper', bare('const plot={update(){paint()}};plot.update()')],
    ['buffer copied to the visible canvas', bare(buffer + copy)],
    ['nested detached buffer copied to the visible canvas', bare(group + buffer + 'box.append(buffer);' + copy)],
    ['draw before mounting', '<div></div>' + script(buffer + 'buffer.onclick=()=>pen.fillRect(0,0,20,10);document.querySelector("div").append(buffer)')],
    ['draw before mounting a parent', bare(group + buffer + 'box.append(buffer);document.body.append(box)')],
    ['scheduled drawing', bare('requestAnimationFrame(paint)')],
    ['callback parameter', bare('function start(render){render()} start(paint)')],
    ['returned object', bare('function make(){return {draw:paint}} const chart=make();chart.draw()')],
    ['canvas fill', bare('function fill(pen){pen.beginPath();pen.rect(0,0,40,30);pen.fill()}fill(ctx)')],
    ['conditional invocation', bare('const ready=true;ready && paint()')],
    ['nested initialization', bare('(()=>{function init(){paint()} init()})()')],
    ['load event', bare('window.addEventListener("load",paint)')],
    ['resize observer', bare('const observer=new ResizeObserver(paint);observer.observe(el)')],
    ['animation loop', bare('function frame(){paint();requestAnimationFrame(frame)}frame()')],
  ])('finds a reachable first canvas render through %s', (_, html) => {
    expect(checkPage(html)).toMatchObject({ ok: true, source: html, repairs: [] })
  })

  it.each([
    ['input only', bar(onInput)],
    ['unrelated numeric conversion', bar('const width=Number(s.value);' + onInput)],
    ['unrelated title', bar('s.setAttribute("title","面积");' + onInput)],
    ['click only', bare('')],
    ['painting only a detached buffer', bare(buffer)],
    ['painting inside a detached parent', bare(group + buffer + 'box.appendChild(buffer)')],
    ['mounting the wrong buffer', bare(buffer + 'document.body.append(document.createElement("canvas"))')],
    ['moving a painted canvas off the page', bare(group + buffer + 'document.body.append(buffer);box.append(buffer)')],
    ['removing a painted canvas', bare(buffer + 'document.body.append(buffer);buffer.remove()')],
    ['numeric width', bare('const width=Number(el.width)')],
    ['string width', bare('const label=String(el.width)')],
    ['canvas title', bare('el.setAttribute("title","图例")')],
    ['unrelated method', bare('const chart={draw(){paint()},init(){}};chart.init()')],
    ['unobserved callback', bare('new ResizeObserver(paint)')],
    ['unrelated schedule', bare('requestAnimationFrame(()=>String(el.width))')],
    ['shadowed renderer', bare('function start(paint){paint()}start(()=>{})')],
    ['unreachable cycle', bare('function a(){b()}function b(){a()}a()')],
    ['unrelated typed array', bare('new Uint8Array(32).fill(1)')],
    ['explicit array creation', bare('const values=Array(4);values.fill(0)')],
    ['short circuit', bare('const ready=false;ready && paint()')],
    ['unused conditional', bare('true ? Number(el.width) : paint()')],
    ['unrelated array operation', bare('const samples=[1,2];samples.fill(0)')],
  ])('does not publish a blank canvas with %s', (_, html) => {
    expect(checkPage(html)).toEqual({ ok: false, reason: 'empty' })
  })

  it.each([
    ['inline handler', 'b.addEventListener("click",()=>{' + update + '})'],
    ['fixed template name', action + 'b.addEventListener(`click`,run)'],
    ['aliased fixed template name', action + 'const name=`click`;b.addEventListener(name,run)'],
    ['reset after clearing', action + 'b.onclick=run;b.onclick=null;b.onclick=run'],
    ['independent listener before clear', action + bind + ';b.onclick=null'],
    ['independent listener after assignment', action + 'b.onclick=run;' + bind + ';b.onclick=null'],
    ['conditional clear', action + 'b.onclick=run;if(b.disabled)b.onclick=null'],
    ['short-circuit clear', action + 'b.onclick=run;b.disabled && (b.onclick=null)'],
    ['skipped fallback assignment', action + 'b.onclick=run;b.onclick ||= null'],
    ['another property', action + 'b.onkeydown=run;b.onclick=run;b.onclick=null'],
    ['another target', action + 'b.onclick=run;o.onclick=run;o.onclick=null'],
    ['aliased listener target', action + 'const other=b;other.onclick=run;b.onclick=null;other.onclick=run'],
    ['named callback', bind + ';function run(){' + update + '}'],
    ['called initializer', action + setup + 'connect()'],
    ['delegation', 'document.addEventListener("click",e=>{if(e.target===b){' + update + '}})'],
    ['aliased handler', action + 'const show=run;b.onclick=show'],
    ['shadowed name in unused block', action + '{const run=()=>{}}' + bind],
    ['array callback', '[b].forEach(el=>el.addEventListener("click",()=>{' + update + '}))'],
    ['new button mounted first', create + 'document.body.append(child);' + listen],
    ['new button bound first', create + listen + 'document.body.appendChild(child)'],
    ['buttons mounted as a group', group + 'for(const v of [1,2]){' + create + listen + 'box.appendChild(child)}document.body.append(box)'],
    ['buttons accumulated in a list', 'const list=[];' + create + listen + 'list.push(child);document.body.append(...list)'],
    ['spread mapped buttons', 'const buttons=[1,2].map(v=>{' + create + listen + 'return child});document.body.append(...buttons)'],
    ['event names in a list', action + '["input","click"].forEach(name=>b.addEventListener(name,run))'],
    ['local registration helper', 'const on=(event,f)=>b.addEventListener(event,f);' + action + 'on("click",run)'],
  ])('keeps a working %s', (_, code) => {
    expect(checkPage(button(code))).toMatchObject({ ok: true })
  })

  it.each([
    ['fixed list', 'for(const type of ["input","change"])s.addEventListener(type,show)', true],
    ['aliased list', 'const types=["input","change"];for(const type of types){s.addEventListener(type,show)}', true],
    ['predeclared variable', 'let type;for(type of ["input"])s.addEventListener(type,show)', true],
    ['nested list', 'for(const types of [["resize"],[`input`]])for(const type of types)s.addEventListener(type,show)', true],
    ['shadowed name', 'const type="input";for(const type of ["resize"])s.addEventListener(type,show)', false],
    ['empty list', 'for(const type of [])s.addEventListener("input",show)', false],
    ['early break', 'for(const type of ["resize","input"]){s.addEventListener(type,show);break}', false],
    ['unreachable registration', 'for(const type of ["input"]){continue;s.addEventListener(type,show)}', false],
    ['non-gesture list', 'for(const type of ["resize","load"])s.addEventListener(type,show)', false],
  ] as const)('checks for…of registration with %s', (_, code, active) => {
    const html = '<input type="range"><output>25</output>' + script(
      'const s=document.querySelector("input"),o=document.querySelector("output");function show(){o.textContent=s.value}' + code)
    expect(checkPage(html)).toMatchObject(active ? { ok: true } : { ok: false, reason: 'inactive' })
  })

  it('bounds nested traversal of a fixed list even when the body grows it', () => {
    const nested = Array.from({ length: 12 }, (_, i) => 'for(const x' + i + ' of list)').join('')
    expect(checkPage(button('const list=[1,2,3,4,5,6];' + nested + 'list.push(1)'))).toEqual({ ok: false, reason: 'inactive' })
  })

  it('bounds repeated startup calls even when every helper invokes the next twice', () => {
    const chain = Array.from({ length: 22 }, (_, i) => 'function f' + i + '(){f' + (i + 1) + '();f' + (i + 1) + '()}')
    expect(checkPage(button(chain.join('') + 'function f22(){}f0()'))).toEqual({ ok: false, reason: 'inactive' })
  })

  it.each([
    ['interpolated event name', action + 'b.addEventListener(`click${o.value}`,run)'],
    ['cleared property', action + 'b.onclick=run;b.onclick=null'],
    ['cleared through an alias', action + 'const same=b;b.onclick=run;same.onclick=null'],
    ['empty replacement', action + 'b.onclick=run;b.onclick=()=>{}'],
    ['named empty replacement', action + 'function noop(){}b.onclick=run;b.onclick=noop'],
    ['cleared before mounting', create + action + 'child.onclick=run;child.onclick=null;document.body.append(child)'],
    ['definite clear', action + 'b.onclick=run;if(true)b.onclick=null'],
    ['body cleared through alias', action + 'const root=document.body;root.onclick=run;document.body.onclick=null'],
    ['document property cleared', action + 'document.onclick=run;document.onclick=null'],
    ['named empty function', 'function run(){}' + bind],
    ['assigned empty function', 'function show(){}b.onclick=show'],
    ['unreached binding', 'function init(){b.addEventListener("click",()=>{' + update + '})}'],
    ['initializer not called', action + setup],
    ['empty arrow through an initializer', 'const run=()=>{};' + setup + 'connect()'],
    ['empty alias', 'const noop=()=>{};const run=noop;' + bind],
    ['shadowed callback', action + 'function connect(){function run(){}' + bind + '}connect()'],
    ['empty callback passed to a helper', 'function on(run){' + bind + '}on(()=>{})'],
    ['unrelated call', action + setup + 'Number(1)'],
    ['literal false branch', action + setup + 'if(false)connect()'],
    ['constant false branch', action + setup + 'const ready=false;if(ready)connect()'],
    ['skipped loop', action + setup + 'while(false)connect()'],
    ['skipped initializer', action + setup + 'true || connect()'],
    ['return before action', 'function run(){return;' + update + '}' + bind],
    ['void handler', 'b.onclick=()=>void 0'],
    ['local constant only', 'function run(){const x=1}' + bind],
    ['after return', action + 'function init(){return;' + bind + '}init()'],
    ['handler on an unmounted button', create + listen],
    ['detached subtree', group + create + listen + 'box.append(child)'],
    ['unrelated insertion', group + create + listen + 'document.body.append(box)'],
    ['detached property handler', create + 'child.onclick=()=>{' + update + '}'],
    ['circular insertion', group + create + listen + 'box.append(child);child.append(box)'],
    ['empty list', action + '[].forEach(el=>el.onclick=run)'],
    ['recursive initializer', action + 'function init(){init()}init()'],
  ])('rejects a button with %s', (_, code) => {
    expect(checkPage(button(code))).toEqual({ ok: false, reason: 'inactive' })
  })
})
