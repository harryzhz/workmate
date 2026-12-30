// Markdown treats four spaces or a tab as code. Never normalize that into a command.
const prefix = /^(?:[ \t]*[\r\n])* {0,3}(?:\/apps(?=\s|$)|apps[：:])/iu
const example = /^(?: {4}| {0,3}(?:\t|>|~~~|```))/m
const quoted = /`[^`\n]*`|“[^”\n]*”|「[^」\n]*」|『[^』\n]*』|"[^"\n]*"/g

export function appsBrief(text: string): string {
  return text.replace(prefix, '').trim()
}

// Rejecting an attachment or deferring implementation is compatible with a trial.
// Normalize only for classification, never remove constraints from the actual brief.
function intentText(brief: string) {
  return brief.replace(quoted, ' ').replace(/\s+/g, ' ')
    .replace(/(?:不是要|不是让你|不用|不必|不要|别|暂不|先不|无需|不需要)(?:给我|发我|发|给|生成|输出|附上|提供|做成|写|改|动|修改|提交|推送|实际|直接|真的|去| ){0,6}(?:(?:html|pdf|zip)\s*)?(?:文件|附件|代码|源码|仓库|项目|开发|实施|实现|上线|部署|提(?:交)?\s*pr)/gi, '')
    .replace(/((?:确认|通过|定稿|同意|批准|试一遍|试一下|试用|点点看)[^。！？]{0,14}?)(?:才|再).{0,12}(?:实现|开发|(?:提交|改|写)代码|上线|落地|动手|实施|编码)/g, '$1')
    .replace(/\b(?:do not|don't|no|without|skip) (?:send(?:ing)? |writ(?:e|ing) |chang(?:e|ing) |touch(?:ing)? |commit(?:ting)? |an? |the ){0,4}(?:code|files?|attachments?|implementation|html (?:files?|attachments?))\b/gi, '')
    .replace(/\b(?:then |only )?(?:implement|develop|code)\b.{0,18}\b(?:after|once)\b.{0,18}\b(?:approve|approved|approval|confirm|confirmation)\b/gi, 'approval')
    .replace(/\b(?:before|prior to) (?:implement(?:ation|ing)?|develop(?:ment|ing)?|coding|writing code)\b/gi, '')
}

const artifact = /原型|小样|样机|(?:交互|互动)(?:式|页面|界面|演示|体验|探索|模拟|预览|图|应用|工具)|试算器|模拟器|调色盘|调色板|\b(?:interactive|prototype|demo|mock-?up|wireframe|playground|simulator|calculator)\b/iu
const control = /(?:可(?:以)?|能)(?:直接|手动|自由|自己)?(?:操作|点选|点击|试用|拖动|拖拽|调节|调整|调参|交互|玩|下钻|勾选|筛选|切换|编辑|修改|动手试)|\b(?:clickable|draggable|editable|drill[ -]?down|hands[ -]?on)\b/iu

function declined(text: string) {
  // Match negation in the same clause as the UI, including requests that only
  // name a control. “别发文件，做成可下钻的漏斗” still asks for that control.
  const negation = /(?:不要|不用|不想|无需|不需要|别|禁止|先不|暂不|不做|不生成|取消|\b(?:do not|don't|no|without|skip|avoid)\b)[^，,。！？.!?]{0,48}/giu
  for (const [clause] of text.matchAll(negation)) {
    if (artifact.test(clause) || control.test(clause) ||
        /演示|页面|界面|交互|预览|试用|动手|点点|可视化|模拟|试一遍|走一遍|体验一下|\b(?:mock up|preview|apps?|trials?|click through)\b/iu.test(clause)) return true
  }
  return /(?:只|仅)(?:要|用|需|想|给我|给|做|提供|输出|看|讲|写|说明|描述|解释|分析|发|返回|回复|列|谈| ){0,5}(?:文本|文字|口头|思路|方案|建议|原理|理由|逻辑|需求|代码|源码|截图|图片|文档)|(?:仅|只)(?:讨论|分析|聊聊|解释|描述|说说|讲讲)/u.test(text) ||
    /\b(?:only|just)\s+(?:discuss|explain|describe|text|talk|the code)\b|\btext only\b/iu.test(text)
}

function needsFileOrChanges(text: string) {
  return /(?:html|pdf|pptx?|xlsx?|csv|zip|excel|word)\s*(?:文件|附件)|下载|附件|导出为|文件发我|源码发我|发我文件|(?:可|能)编辑的(?:文档|文件)/iu.test(text) ||
    /(?:发我|给我|返回|生成|导出|保存为|打包成|提供|输出|只要)(?:一份|一个|可下载的)?\s*(?:html|pdf|pptx?|xlsx?|csv|zip|源码|代码|(?:本地|独立)?文件)/iu.test(text) ||
    /修复|修一下|重构|排查|排障|调试|部署|上线|发版|合并|接入|提(?:交)?\s*pr\b|仓库里|项目里|代码中|\.(?:tsx?|jsx?|vue)\b/iu.test(text) ||
    /(?:修改|改动|优化|调整|更新|改一下|改写|提交|写|改)[^，。！？]{0,10}(?:代码|源码|仓库|项目文件|组件|配置文件)|(?:直接|现在|开始|帮我|请|去|马上|并|用代码)(?:实现|开发|编码|改项目)|(?:实现|开发).{0,8}(?:组件|功能|交互|原型|页面|界面)|(?:原型|演示|页面)的?(?:源代码|源码)/iu.test(text) ||
    /\b(?:fix|debug|refactor|implement|deploy|patch|commit|troubleshoot|download(?:able)?|attachments?|source code|(?:as|send|export) (?:a |an )?file|(?:html|pdf|csv|zip) files?)\b|\b(?:modify|change|update)\b.{0,24}\b(?:code|repo|component|file)\b/iu.test(text)
}

const screen = /[\p{L}\d]页|页面|界面|看板|布局|设计稿|交互稿|弹窗|\b(?:screen|page|dashboard|ui|layout|dialog)\b/iu
const create = /设计|制作|做|画|出一|搭|生成|来个|\b(?:design|build|make|create|generate|draw|mock up)\b/iu
const request = /给我|我想|我要|想要|我需要|展示|提供|\b(?:give|show|want|need|get)\b/iu
const review = /确认|过目|先看|看看|看下|看一|审一下|预览|试用|试试|点一下|体验|感受|\b(?:review|approve|approval|preview|try|confirm|sign off)\b/iu
const explore = /教我|带我|让我|展示|互动一下|动手|试用|试试|预览|拖一拖|点一点|\b(?:let me|try|preview|explore|play with)\b/iu

function isDiscussionOrLookup(text: string) {
  if (/^(?:请|先|帮我|给我|麻烦你?){0,3}(?:讲讲|讲一下|解释|说明一下|介绍一下|说说)/u.test(text) ||
      /(?:示例|例子|原型|入口)(?:在(?:哪|什么地方)|怎么找)|(?:有什么(?:用|好处)|怎么翻译)[？?。！!]*$/u.test(text)) return true
  if (/^(?:如何|怎么|怎样|为何|为什么|什么是|用户说|他说|她说|示例|引用|我想知道)|什么意思|是什么|有何区别|是否应该|是否需要|建议吗|讨论|分析一下|聊聊|指令|命令|报错|不生效|打不开|没生成|失败原因|没反应|查日志|加载失败|有(?:没有|什么)问题|需求评审|实现原理|设计(?:思路|建议|原则|流程|规范)/u.test(text) ||
      /^(?:(?:please|can you|could you) )?(?:what is|what are|why|how (?:do|does|to|can i)|review|explain|discuss)\b|\b(?:not working|doesn't work|commands?)\b/i.test(text)) return true
  // “How do I build a demo?” asks for instructions. “What happens if I change
  // the discount? Make it adjustable” asks to explore the underlying quantity.
  if (/(?:如何|怎么|怎样|为何|为什么)(?:能|可以|没|不|要|去|才能)?(?:做|生成|设计|开发|制作|实现|触发|打开)|\bhow to (?:make|create|design|build|open)\b/iu.test(text)) return true
  const existing = /已有|现有|刚才|之前|上次|昨天|昨晚|今天|(?:上|这|本|前)(?:个)?(?:周|星期|月|季度)|现在|目前|当前|已生成|已做|做好的|原来的|\b(?:existing|current|previous|yesterday|today|already)\b/iu
  const lookup = /查看|打开|查询|看看|看下|看一|查下|多少|几条|列出|预览|展示|\b(?:show|open|list|preview|find|how many)\b/iu
  return existing.test(text) && lookup.test(text) && !create.test(text.replace(/(?:生成|做|设计)(?:好|过)?的/g, ''))
}

// A short request can name only a gesture and its feedback, a hands-on
// exercise, or the control and its visual target. Do not mine these from prose.
function shortTrial(text: string) {
  const phrase = text.replace(/^(?:请|先|让我|我想|给我){0,3}/u, '').replace(/[。！!？?]+$/u, '')
  if (/^(?:拖动?|拖拽|滑动|拉动|调节)[\p{L}\d]{1,12}[，, ]?(?:看看?|观察)[\p{L}\d]{1,12}(?:(?:怎么|如何)变化?|的变化)$/u.test(phrase)) return true
  if (/^(?:动手|上手|亲自)试(?:一下|试)?[\p{L}\d]{2,24}$/u.test(phrase)) {
    return !/脚本|命令|运行|执行|开发|代码|仓库|项目|环境|配置|提交|删除|发布|安装|怎么|如何|为什么|什么|哪里|的原理$|吗$|呢$/u.test(phrase)
  }
  const feature = control.exec(phrase)
  if (feature?.index === 0 && /^的?[\p{L}\d]{0,10}(?:图表?|看板|漏斗|列表|表格|日历|时间线|地图)$/u.test(phrase.slice(feature[0].length))) return true
  const widget = artifact.exec(phrase)
  return widget?.index === 0 && /^上?直接(?:混色|调色|调参|试算|点选|拖动|切换|下钻)$/u.test(phrase.slice(widget[0].length))
}

function wantsPrototype(text: string) {
  if (isDiscussionOrLookup(text)) return false
  if (shortTrial(text)) return true
  if (/^(?:交互演示|交互探索|原型|可交互演示|interactive demo|prototype)[：:]\s*\S/iu.test(text)) return true
  // A hands-on trial can be a direct request without a named UI or artifact.
  if (/点点看|点着试|(?:让我|我想|我要|先)(?:直接|自己)?(?:拖拽|拖动|点一点)|\b(?:mock up|let me click through)\b/iu.test(text)) return true
  if (/(?:动手试|上手试|亲自试|试一遍|走一遍|体验一下)/u.test(text) &&
      /流程|示例|例子|演示|展示|教我|带我|\b(?:flow|demo|example)\b/iu.test(text)) return true
  const design = create.exec(text)
  const ask = request.exec(text)
  const target = artifact.exec(text) ?? control.exec(text)
  if (target && (explore.test(text) || design && design.index < target.index || ask && ask.index < target.index)) return true
  if (/^先设计(?:一版|一下)?(?:再|给我|让我)?确认/.test(text)) return true
  return screen.test(text) && review.test(text) && (explore.test(text) || !!design)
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
