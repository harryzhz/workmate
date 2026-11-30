import { describe, expect, it } from 'vitest'
import {
  buildLarkPostPayload,
  buildReplyCard,
  formatMarkdownForLarkCard,
  formatMarkdownForLarkPost,
  LarkBotConfigSchema,
} from '../src/index.js'

function createBot() {
  return LarkBotConfigSchema.parse({
    id: 'demo-bot',
    name: 'DemoBot',
    larkAppId: 'cli_test',
    larkAppSecret: 'sec_test',
    defaultWorkingDir: '/Users/demo/workspace',
  })
}

describe('Feishu Markdown fenced code block and list normalization', () => {
  it('lifts list-indented fenced code blocks to column 0 with blank-line isolation and cleans continuation text', () => {
    const raw = [
      '### 接下来二选一',
      '',
      '1. **一步到位（推荐）**：在终端执行下面这行命令：',
      '   ```bash',
      '   sudo bash /Users/demo/setup-proxy.sh',
      '   ```',
      '   脚本会自动完成配置与验收。',
      '   - **注意事项**：不要把主密钥发到公开群。',
      '   - *也可直接回我继续处理。*',
      '',
      '2. **临时方案**：先保留端口访问。',
    ].join('\n')

    const formatted = formatMarkdownForLarkCard(raw)
    expect(formatted).toBe(
      [
        '##### 接下来二选一',
        '',
        '1. **一步到位（推荐）**：在终端执行下面这行命令：',
        '',
        '```bash',
        'sudo bash /Users/demo/setup-proxy.sh',
        '```',
        '',
        '脚本会自动完成配置与验收。',
        '- **注意事项**：不要把主密钥发到公开群。',
        '- *也可直接回我继续处理。*',
        '',
        '2. **临时方案**：先保留端口访问。',
      ].join('\n'),
    )

    const card = buildReplyCard({ markdown: raw, bot: createBot() }) as {
      body: { elements: Array<{ tag: string; content?: string }> }
    }
    const mdContent = card.body.elements[0]?.content ?? ''
    expect(mdContent).toContain('\n\n```bash\nsudo bash /Users/demo/setup-proxy.sh\n```\n\n')
    expect(mdContent).not.toContain('   ```bash')
    expect(mdContent).not.toContain('        - **注意事项**')
  })

  it('preserves relative internal code indentation when dedenting nested fenced blocks and keeps column-0 leading spaces intact', () => {
    const nestedPython = [
      '- 示例代码：',
      '  ```python',
      '  def greet(name):',
      '      if name:',
      '          return f"hi {name}"',
      '      return "hi"',
      '  ```',
    ].join('\n')

    expect(formatMarkdownForLarkCard(nestedPython)).toBe(
      [
        '- 示例代码：',
        '',
        '```python',
        'def greet(name):',
        '    if name:',
        '        return f"hi {name}"',
        '    return "hi"',
        '```',
      ].join('\n'),
    )

    const topLevelIndentedYaml = ['```yaml', '  service:', '    port: 8080', '```'].join('\n')
    expect(formatMarkdownForLarkCard(topLevelIndentedYaml)).toBe(topLevelIndentedYaml)
  })

  it('normalizes tilde fences, preserves nested backtick fences, and auto-closes unclosed fences', () => {
    const tildeFence = ['说明如下：', '  ~~~json', '  {"ok": true}', '  ~~~'].join('\n')
    expect(formatMarkdownForLarkPost(tildeFence)).toBe(
      ['说明如下：', '', '```json', '{"ok": true}', '```'].join('\n'),
    )

    const nestedBackticks = [
      '1. 示例：',
      '   ````markdown',
      '   ```bash',
      '   echo ok',
      '   ```',
      '   ````',
    ].join('\n')
    expect(formatMarkdownForLarkCard(nestedBackticks)).toBe(
      ['1. 示例：', '', '````markdown', '```bash', 'echo ok', '```', '````'].join('\n'),
    )

    const unclosed = ['1. 片段：', '   ```ts', '   const n = 1'].join('\n')
    expect(formatMarkdownForLarkCard(unclosed)).toBe(
      ['1. 片段：', '', '```ts', 'const n = 1', '```'].join('\n'),
    )
  })

  it('extracts blockquote-nested fenced code blocks and exits fence cleanly when blockquote ends', () => {
    const quoted = [
      '> 参考命令：',
      '> ```bash',
      '> echo "hello"',
      '>   echo "nested"',
      '> ```',
      '> 完成后复核状态。',
    ].join('\n')

    expect(formatMarkdownForLarkCard(quoted)).toBe(
      [
        '> 参考命令：',
        '',
        '```bash',
        'echo "hello"',
        '  echo "nested"',
        '```',
        '',
        '> 完成后复核状态。',
      ].join('\n'),
    )

    const implicitExit = ['> ```sh', '> echo "hi"', '正文 **加粗 ** 恢复'].join('\n')
    expect(formatMarkdownForLarkCard(implicitExit)).toBe(
      ['```sh', 'echo "hi"', '```', '', '正文 **加粗** 恢复'].join('\n'),
    )
  })

  it('does not treat single-line triple-backtick inline code spans as unclosed fenced blocks', () => {
    const raw = ['```inline_code``` 后面还有内容', '下一行 **需要修复的加粗 ** 和 __下划线__'].join(
      '\n',
    )
    expect(formatMarkdownForLarkCard(raw)).toBe(
      ['```inline_code``` 后面还有内容', '下一行 **需要修复的加粗** 和 **下划线**'].join('\n'),
    )
  })

  it('normalizes 2-space, 3-space, and 4-space nested lists accurately without inflating 3-space children to 8 spaces', () => {
    const raw = [
      '1. 一级有序项',
      '   - 二级无序项 A',
      '   - 二级无序项 B',
      '     - 三级无序项 B1',
      '2. 另一一级有序项',
      '    - 四空格二级项',
      '        - 八空格三级项',
    ].join('\n')

    expect(formatMarkdownForLarkCard(raw)).toBe(
      [
        '1. 一级有序项',
        '    - 二级无序项 A',
        '    - 二级无序项 B',
        '        - 三级无序项 B1',
        '2. 另一一级有序项',
        '    - 四空格二级项',
        '        - 八空格三级项',
      ].join('\n'),
    )

    const post = buildLarkPostPayload(raw) as {
      zh_cn: { content: Array<Array<{ tag: string; text: string }>> }
    }
    expect(post.zh_cn.content[0]?.[0]?.text).toContain('\n    - 二级无序项 A\n')
    expect(post.zh_cn.content[0]?.[0]?.text).not.toContain('\n        - 二级无序项 A\n')
  })
})
