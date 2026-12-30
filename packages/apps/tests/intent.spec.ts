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
