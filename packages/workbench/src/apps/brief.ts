import { isAppsPublic } from '@workmate/apps/apps-privacy'

const interaction = /分组|分为|分成|状态|详情|筛选|搜索|保留|切换|看板|列表|视图|布局|入口|选择|操作|点击|输入|拖动|滑动|按钮|重置|对比|比较|试算|计算|显示|展示|联动|结果|步骤|流程|初始|示例数据|单价|分母|区间|阶段|网格|\b(?:tabs?|status|grouped|details?|filter|search|select|switch|board|list|view|layout|show|click|input|drag|reset|compare|total|steps?|sample data)\b/iu
const unsafe = /[<>{}`]|~~~|^\s*>|https?:|(?:file|data):|\[已(?:隐藏|脱敏)|\[REDACTED|系统提示|私有|工具(?:调用|结果|输出)|\b(?:token|secret|password|tool_call|session_id|system[_ ]prompt)\b/imu

// Called only with this turn's acknowledged public body. Do not load conversation
// history, attachments, model reasoning or the text of a tool result.
export function designNotes(body: string) {
  if (body.length > 16_384 || unsafe.test(body) || !isAppsPublic(body)) return
  const notes: string[] = []
  for (const line of body.split(/[\r\n]+|(?<=[。！？])/u)) {
    const sentence = line.trim().replace(/^[#*\s-]+/u, '').replace(/\*\*/g, '')
    if (!sentence || sentence.length > 320 || !interaction.test(sentence)) continue
    if ([...notes, sentence].join(' ').length > 960 || notes.length >= 8) break
    notes.push(sentence)
  }
  const design = notes.join(' ')
  return design && isAppsPublic(design) ? design : undefined
}

export function asksForDetails(body: string) {
  return /^(?:请(?:先)?补充|还需要(?:你)?(?:提供|确认|补充)|请先说明|请问(?:你)?(?:想|要)|please (?:clarify|specify|provide)|what (?:should|would you like))/iu
    .test(body.trim().replace(/^[#*\s-]+/u, ''))
}

// A bare approval request only makes sense with a design from the current answer.
export function needsDesign(brief: string) {
  return /^(?:请|帮我|给我|先|把|这个|那个|上面(?:的)?|刚才(?:的)?|按刚才(?:的)?|设计|做|出|来|一下|一版|一个|个|页面|界面|原型|方案|出来|再|让我|我|看看|看下|确认|过目|吧|[，。！？、\s]){1,40}$/u.test(brief)
}
