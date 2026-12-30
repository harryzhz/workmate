// Markdown treats four spaces or a tab as code. Never normalize that into a command.
const prefix = /^(?:[ \t]*[\r\n])* {0,3}(?:\/apps(?=\s|$)|apps[：:])/iu
const example = /^(?: {4}| {0,3}(?:\t|>|~~~|```))/m
const quoted = /`[^`\n]*`|“[^”\n]*”|「[^」\n]*」|『[^』\n]*』|"[^"\n]*"/g

export function appsBrief(text: string): string {
  return text.replace(prefix, '').trim()
}

// Remove only explicit deferrals from the decision text. Preserve the original brief.
function intentText(brief: string) {
  return brief.replace(quoted, ' ').replace(/\s+/g, ' ')
    .replace(/(?:不用|不必|不要|别|暂不|先不|无需|不需要)(?:给我|发我|发|给|生成|输出|附上|提供|做成|写|改|动|修改|实际|直接|真的|去| ){0,6}(?:html\s*文件|附件|代码|源码|仓库|项目|开发|实施|实现|上线|部署)/gi, '')
    .replace(/(确认|通过|定稿|同意|批准)[^。！？]{0,10}(?:才|再).{0,12}(?:实现|开发|改代码|写代码|上线|落地|动手|实施|编码)/g, '$1')
    .replace(/\b(?:do not|don't|no|without|skip) (?:send(?:ing)? |writ(?:e|ing) |chang(?:e|ing) |touch(?:ing)? |an? |the ){0,4}(?:code|files?|attachments?|implementation|html files?)\b/gi, '')
    .replace(/\b(?:then |only )?(?:implement|develop|code)\b.{0,18}\b(?:after|once)\b.{0,18}\b(?:approve|approved|approval|confirm|confirmation)\b/gi, 'approval')
    .replace(/\b(?:before|prior to) (?:implement(?:ation|ing)?|develop(?:ment|ing)?|coding|writing code)\b/gi, '')
}

function declined(text: string) {
  return /(?:不要|不用|不想|无需|不需要|别|禁止|先不|暂不|不做|不生成|取消).{0,18}(?:原型|演示|页面|界面|交互|预览|可视化|模拟|apps\b)/iu.test(text) ||
    /(?:只|仅)(?:要|用|需|想|给|做|提供|输出|看|讲|写|说明|描述|解释|分析|发|返回|回复|列|谈| ){0,5}(?:文本|文字|口头|思路|方案|建议|原理|理由|逻辑|需求|代码|源码|截图|图片|文档)|(?:仅|只)(?:讨论|分析|聊聊|解释|描述|说说|讲讲)/u.test(text) ||
    /\b(?:do not|don't|no|without|skip|avoid)\b.{0,35}\b(?:prototype|mock-?up|demo|interactive|preview|app)s?\b|\b(?:only|just)\s+(?:discuss|explain|describe|text|talk|the code)\b/iu.test(text)
}

function needsFileOrChanges(text: string) {
  return /(?:html|pdf|pptx?|xlsx?|csv|zip)\s*(?:文件|附件)|下载|附件|导出为|文件发我|源码发我|发我文件/iu.test(text) ||
    /(?:发我|给我|返回|生成|导出|保存为|打包成|提供|输出)(?:一份|一个|可下载的)?\s*(?:html|pdf|pptx?|xlsx?|csv|zip|源码|代码)/iu.test(text) ||
    /修复|修一下|重构|排查|排障|调试|部署|上线|合并|接入|提\s*pr|仓库里|项目里|代码中|\.tsx?\b|\.vue\b/iu.test(text) ||
    /(?:修改|改动|优化|调整|更新|改一下|改写|提交|写|改).{0,10}(?:代码|源码|仓库|项目|组件|\.js\b|配置文件)|(?:直接|现在|开始|帮我|请|去|马上|并|用代码)(?:实现|开发|编码)|(?:实现|开发).{0,8}(?:组件|功能|交互|原型|页面|界面)|(?:原型|演示|页面)的?(?:源代码|源码)/iu.test(text) ||
    /\b(?:fix|debug|refactor|implement|deploy|patch|commit|troubleshoot|download(?:able)?|attachment|source code|(?:html|pdf|csv|zip) files?)\b|\b(?:modify|change|update)\b.{0,24}\b(?:code|repo|component|file)\b/iu.test(text)
}

const artifact = /原型|(?:交互|互动)(?:式|页面|界面|演示|体验|探索|模拟|预览|图|应用|工具)|可(?:操作|点击|试用|拖动|调节|交互|玩)|试算器|模拟器|demo\b|\b(?:interactive|prototype|mock-?up|wireframe|playground|simulator|calculator)\b/iu
const screen = /[\p{L}\d]页|页面|界面|看板|布局|设计稿|交互稿|\b(?:screen|page|dashboard|ui|layout)\b/iu
const create = /设计|制作|做|画|出一|搭|生成|来个|给我|我想|想要|我需要|展示|提供|\b(?:design|build|make|create|generate|draw|give|show|want|need|get)\b/iu
const review = /确认|过目|先看|看看|看下|看一|审一下|预览|试用|试试|点一下|体验|感受|\b(?:review|approve|approval|preview|try|confirm|sign off)\b/iu
const explore = /教我|带我|让我|展示|互动一下|动手|试用|试试|预览|拖一拖|点一点|\b(?:let me|try|preview|explore|play with)\b/iu

function wantsPrototype(text: string) {
  if (/^(?:如何|怎么|怎样|为何|为什么|什么是|用户说|他说|她说|示例|引用|我想知道|讲一下|说说|介绍一下)|什么意思|是什么|有何区别|是否应该|是否需要|建议吗|讨论|分析一下|聊聊|指令|命令|报错|不生效|打不开|没生成|失败原因|有(?:没有|什么)问题|需求评审|实现原理|设计(?:思路|建议|原则|流程|规范)/u.test(text) ||
      /^(?:(?:please|can you|could you) )?(?:what is|what are|why|how (?:do|does|to|can i)|review|explain|discuss)\b|\b(?:not working|commands?)\b/i.test(text)) return false
  if (/^(?:交互演示|交互探索|原型|可交互演示|interactive demo|prototype)[：:]\s*\S/iu.test(text)) return true
  const design = create.exec(text)
  // An instructional question can appear inside the requested demo's subject.
  // A question *about creating* demos doesn't request one.
  const target = artifact.exec(text)
  if (target && /如何|怎么|怎样|为何|为什么|\bhow to\b/iu.test(text.slice(0, target.index))) return false
  if (target && (explore.test(text) || design && design.index < target.index)) return true
  if (/^先设计(?:一版|一下)?(?:再|给我|让我)?确认/.test(text)) return true
  return screen.test(text) && review.test(text) &&
    (explore.test(text) || /设计|制作|做|画|出一|搭|生成|\b(?:design|build|make|create)\b/iu.test(text))
}

/** Only direct commands and affirmative requests authorize a generation attempt. */
export function appsRequest(text: string): 'explicit' | 'empty' | undefined {
  const explicit = prefix.test(text)
  if (!explicit && (/^\s*\//.test(text) || example.test(text))) return
  const brief = appsBrief(text)
  if (!brief) return explicit ? 'empty' : undefined
  const intent = intentText(brief)
  if (declined(intent) || needsFileOrChanges(intent)) return
  if (explicit && /^(?:怎么用|如何使用|是什么(?:命令)?|用法|帮助|help|what is this|how (?:do i use|to use) (?:this|it))[？?。!！ ]*$/iu.test(intent)) return
  if (explicit || wantsPrototype(intent)) return 'explicit'
}
