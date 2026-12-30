import { describe, expect, it } from 'vitest'
import { appsBrief, appsRequest } from '../src/index.js'

describe('Apps intent', () => {
  it.each(['/apps', '\n   /Apps  ', 'Apps：', '/apps\n'])('gives usage for %j', text => {
    expect(appsRequest(text)).toBe('empty')
    expect(appsBrief(text)).toBe('')
  })

  it.each([
    ['/apps 调整', '调整'], ['  /APPS 试试', '试试'], ['\n /apps\n学习二分查找', '学习二分查找'],
    ['Apps：预算', '预算'], ['先设计任务页让我确认再开发', '先设计任务页让我确认再开发'],
  ])('keeps just the requested public brief for %s', (text, brief) => {
    expect(appsRequest(text)).toBe('explicit')
    expect(appsBrief(text)).toBe(brief)
  })

  it.each([
    '先设计再确认', '用原型展示一下这个流程', '给我设计个界面，先看一版', '先给我设计一下任务页，我确认了以后你再开始实现', '帮我设计任务看板，先确认体验再去改代码',
    '做个可交互的教学演示，帮我理解为什么损失下降', '想要交互演示说明如何用二分法', '做个模拟器解释怎么混色',
    'Give me an interactive demo of how to use binary search', 'Can I get an interactive demo?',
    'Create a prototype first, then implement it after I approve.',
    '今天的任务页功能，先给我设计页面确认', '先做任务页让我确认再开发', '先设计一个任务看板给我看看，确认后再改代码',
    '先给我看个排班原型，能切换日期和查看冲突', '用转化漏斗做个可点击的演示，能切换各阶段',
    '做一个交互式预算试算器，调整人数后实时更新结余', '交互演示：二分查找', '交互演示：试试',
    '用可单步操作的交互演示教我二分查找。让数组、区间、中点、目标可见，能单步、重置、切换目标。',
    '做个交互混色模拟器。以颜色为主画面，调整两种颜色和混合比例，实时对比原色、混合色和十六进制读数。',
    '帮我做个能拖动的混色模拟器', '想要可操作的方案对比', '画个手机结算界面让我先试试',
    '别改代码，先画一个可交互的登录原型', '不要发我 HTML 文件，生成一个可操作原型',
    '给我一个“预算”交互式试算工具，不要附件', '请先做一个页面，确认之后再开发',
    'Design a checkout screen for review before implementation', 'Let me try an interactive color mixer',
    'Build a task board prototype, no code changes', 'Show an interactive demo of binary search',
    'Create an interactive budget calculator without sending a file', 'Make a clickable mockup for me to review',
    'Preview the checkout page', 'I want to explore a conversion funnel with an interactive chart',
  ])('routes direct exploration and pre-implementation review: %s', text => {
    expect(appsRequest(text)).toBe('explicit')
  })

  it.each([
    '我想知道这个交互页面是怎么设计的', '讲一下做原型的流程', '我想要一份原型设计建议',
    'Show me how to make an interactive demo', '给我看看原型的实现原理', '这个原型设计很不错', '帮我看看这个原型有没有问题', '给我看一下这个页面的设计思路',
    '模拟器坏了', '用户说：先做任务页让我确认', '/apps 怎么用', '/apps 是什么命令', 'Can you explain the prototype design?',
    'Please review the prototype design', '帮我做个原型，直接用代码实现', '做个原型并实现到仓库',
    '', '你好', '今天有什么任务', '任务页做得不错', '看看这个页面', '给我确认一下任务清单', '做一个预算表',
    '/page 预算', '/pages', '/apps-old 做个原型', '/apps: demo', '/live 调整', '    /apps 代码', '\t/apps 代码',
    '\n    Apps：代码', '> /apps 引用', '引用：\n> 先做一个任务页面让我确认', '```text\n/apps 预算\n```',
    '`/apps 预算`', '“先给我设计任务页确认”是什么意思', '他写了「给我做一个原型」', '示例 `给我做个交互演示`',
    '解释一下 /apps 命令', '给我讲讲交互原型是什么', '如何做一个交互式原型？', '我们讨论一下原型设计',
    '只要文字，给我说说怎么设计交互原型', '不要做原型，只说思路', '别给我生成交互页面', '先不要做可交互演示',
    '给我做一个任务页原型，发我 HTML 文件', '给我一份可下载的交互原型', '只要交互原型的源码',
    '修复任务页原型打不开的问题', '帮我优化原型组件代码', '重构交互演示并提交 PR', '请直接实现结算页原型',
    '帮我写交互式页面的代码', '改一下 src/Prototype.tsx', '调试预算原型', '请排查为何交互演示失败',
    'Do not build an interactive demo', 'Only discuss the prototype design', 'How do I make an interactive prototype?',
    'Build a prototype as a downloadable HTML file', 'Please fix the interactive prototype', 'Design a demo and commit the code',
    '/apps 只要文字解释', '/apps 做一个原型，提供 HTML 文件', '/apps 修复原型组件代码',
  ])('leaves non-generation intent alone: %s', text => {
    expect(appsRequest(text)).toBeUndefined()
  })
})

describe('Apps hands-on trials and existing work', () => {
  it.each([
    '用交互演示教我二分查找的原理', '把上周的看板做成可下钻的图表',
    '点点看审批流程', '拖人数看成本怎么变', '动手试梯度下降', '可下钻的漏斗', '调色盘直接混色',
    '拖动折扣，看总额如何变化？', '亲自试一下二分查找', '可切换的趋势图', '模拟器直接调参',
    '先把页面设计出来给我确认一下，暂时不用提交代码',
    '让我直接点点看这个审批流程', '做成可下钻的漏斗', '用能动手试的例子演示梯度下降',
    '做一个 RGB 调色盘，我想直接混色', '让我拖拽调整排班',
    '把商品列表做成能勾选筛选条件的小样，先让我点点看。',
    '我想试下改折扣以后总价怎么变，先做个可操作的报价单。',
    '先别上线。把邀请成员的弹窗做成原型给我试用。',
    '给我做个能调参数的模拟器，看看球怎么落下。', '先让我试一遍注册流程再写代码。',
    '不是要 HTML 附件，我要可以直接切换方案的交互预览。',
    '请不要提交 PR，先做个原型', '给我做个可以编辑项目名称的清单',
    '做成能修改价格的报价单', '/apps 做一个可修改单价的报价单',
    '/apps 帮我演示怎么把超过预算的项目筛出来',
    'Mock up the checkout flow so I can try it before implementation.',
    'Mock up a settings flow.', 'Let me click through the onboarding flow.',
    'Build a clickable calendar with editable prices.', '别发文件，做成可下钻的漏斗',
  ])('recognizes a trial or control, preserving the full design constraints: %s', text => {
    expect(appsRequest(text)).toBe('explicit')
    expect(appsBrief(text)).toBe(text.replace(/^\/apps /, ''))
  })

  it.each([
    '给我看看上周的看板', '给我看看上周可下钻的漏斗', '打开上个月做好的交互原型',
    '拖人数看成本怎么变，这句话怎么翻译？', '上次拖人数看成本怎么变，最后测到的成本是多少？',
    '给我讲讲拖人数看成本怎么变背后的计算公式', '动手试梯度下降有什么好处？',
    '我昨天动手试梯度下降时遇到发散，为什么？', '动手试梯度下降的示例在哪里？',
    '先给我讲讲可下钻的漏斗有什么用', '给我看下现有可下钻的漏斗，第二层多少人？',
    '可下钻的漏斗点击后没反应，查一下', '给我讲讲调色盘直接混色的原理',
    '上次用调色盘直接混色，结果色值是多少？', '帮我给调色盘直接混色的组件补单测',
    '动手试一下运行脚本', '动手试一下改代码', '动手试一下项目部署', '动手试梯度下降的原理',
    '不要拖人数看成本怎么变', '只用文字讲解调色盘直接混色', '可下钻的漏斗，给我文件',
    '调色盘直接混色怎么实现？', '把“动手试梯度下降”翻译成英文', '解释一下点点看审批流程',
    '上次的交互看板帮我预览一下', '昨晚的看板给我看看。', '打开上次做好的原型',
    '帮我看看任务页现在有多少条待确认的记录。', '查询原型页面有多少人体验过',
    '审批按钮点了没反应，看看这个页面哪里有问题。', '用户在反馈可交互看板打开慢，排查原因。',
    '今天讨论的交互演示怎么打开？', '把「做一个可操作的原型给我试用」翻译成英文。',
    '请帮我把 /apps 这条命令写进帮助文档。', '先写自动化测试，确认任务页面的功能没回归。',
    '只给我文字解释，我想试一遍流程', '直接修改仓库里原型组件的代码',
    '先做个原型再提交 PR', '我想先试一遍 shell 脚本', '请让我动手试一下发版',
    '给我一份能编辑的文档', '生成可修改的 Excel 文件', '导出一个可点击的原型给我下载',
    'Show me yesterday’s interactive dashboard.', 'How do I mock up a flow?',
    'Please fix the clickable demo.', 'Give me a clickable form and commit it.',
    '不要做可下钻的漏斗', '不用让我试一遍注册流程', "Don't make it clickable.",
    '做个交互原型，生成一个本地文件', '给我做个原型，只要 HTML 源码', 'Create an interactive demo as a file.',
  ])('does not authorize a separate job for a lookup, quote, file or code change: %s', text => {
    expect(appsRequest(text)).toBeUndefined()
  })
})
