import { MAX_PROGRAM_ANSWER, projectReplyBlocks } from '@workmate/live'
import { checkPage } from '@workmate/live/sandbox'

const fixes = {
  missing: '请把交互页放在正文后独立的 workmate-page 围栏中。',
  'no-body': '在围栏前写出可独立阅读的答案。',
  incomplete: '检查页面是否完整，末行单独关闭围栏。',
  multiple: '仅保留一个交互页围栏。',
  format: '核对围栏名称、HTML 片段和结束位置，围栏后不要再写正文。',
  oversize: '精简页面至 48 KiB 以内，完整回答不得超过 128 KiB。',
  privacy: '移除页面中的敏感信息和私有链接。',
  syntax: '检查 HTML 和经典脚本语法，确保文件使用 UTF-8。',
  unsafe: '仅使用沙箱允许的标签、样式和本地操作，移除外部资源与受限接口。',
  'unsupported-tag': '请改用常用静态标签。引文用 p，展开用 button 和内容区，避免 form、blockquote 和 details。',
  'unsupported-attribute': '移除事件属性、外部地址、额外命名空间或受限输入类型。',
  'restricted-style': '使用内联本地样式，移除外部引用、转义和复杂注释。',
  'restricted-script': '检查受限标识符（如 action、top、parent、open、view）、动态 type、innerHTML 和外部接口。输入控件直接写在 HTML 中。',
  empty: '添加可见主体，画布需要在首屏绘制。',
  inactive: '为主操作绑定事件并更新可见结果，或使用原生状态驱动样式。',
}

const rejected = (reason, detail) => ({ ok: false, reason, detail, hint: fixes[detail ?? reason] })

// Bound memory before decoding. Do not echo parser exceptions, guest source or paths.
export async function checkPageInput(input) {
  const chunks = []
  let bytes = 0
  for await (const chunk of input) {
    bytes += chunk.length
    if (bytes > MAX_PROGRAM_ANSWER) return rejected('oversize')
    chunks.push(chunk)
  }
  let raw
  try {
    raw = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
  } catch (error) {
    if (error instanceof TypeError) return rejected('syntax')
    throw error
  }
  const { program, pageIssue } = projectReplyBlocks([raw])
  if (!program) return rejected(pageIssue ?? 'missing')
  const result = checkPage(program)
  return result.ok ? { ok: true, repairs: result.repairs } : rejected(result.reason, result.detail)
}
