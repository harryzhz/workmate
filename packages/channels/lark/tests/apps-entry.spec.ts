import { expect, it } from 'vitest'
import { buildReplyCard, buildReplyPost, appsReplyParts, appsReplyText, normalizeReplyText } from '../src/index.js'

const apps = { origin: 'https://example.org', id: 'A'.repeat(32) }
const bot = { replyFooterEnabled: true, replyFooterTopicTitle: true, replyFooterModel: true,
  replyFooterSignature: true, signature: '署名', dshSessionLinkInCard: true }

it.each([
  [true, true, true, '📌 话题 · 署名 · 模型'],
  [false, true, false, '署名'],
  [false, false, true, '模型'],
  [true, false, false, '📌 话题'],
  [false, false, false, ''],
] as const)('renders independent apps labels without stray separators (%s, %s, %s)', (topic, signature, model, label) => {
  const options = {
    markdown: '完整正文', apps, sessionUrl: 'https://example.org/api/workmate/open?ticket=private',
    topicTitle: '话题', modelLabel: '模型',
    bot: { ...bot, replyFooterTopicTitle: topic, replyFooterSignature: signature, replyFooterModel: model },
  }
  const card = buildReplyCard(options).body as { elements: Array<{ content?: string; tag: string }> }
  expect(card.elements).toHaveLength(label ? 4 : 2)
  expect(card.elements[0]?.content).toBe('完整正文')
  expect(card.elements[1]?.tag).toBe('button')
  const post = buildReplyPost(options).zh_cn as { content: Array<Array<{ text: string; href?: string }>> }
  expect(post.content).toHaveLength(label ? 5 : 3)
  expect(post.content[2]).toEqual([{ tag: 'a', text: '打开 Apps', href: expect.stringContaining('sidebar-semi') }])
  if (label) {
    expect(card.elements[3]?.content).toBe(`<font color='grey'>${label}</font>`)
    expect(post.content[4]?.[0]?.text).toBe('> ' + label)
  }
  expect(JSON.stringify([post, card])).not.toMatch(/private|接管会话|仅本题|限时跟随/)
})

it.each([true, false])('strips capabilities from every label before rendering (card %s)', useCard => {
  const secret = 'https://example.org/api/workmate/open?ticket=private'
  const body = appsReplyParts('完整正文', { topicTitle: secret, modelLabel: secret,
    bot: { ...bot, signature: secret } }, useCard, apps)
  expect(JSON.stringify(body)).not.toMatch(/private|ticket=|接管会话/)
})

it.each([true, false])('removes apps source before Card or Post delivery and label rendering (card %s)', useCard => {
  for (const end of ['', '\n```']) {
    const raw = '公开结论\n```workmate-page\n<script>privateSource()</script>' + end
    expect(normalizeReplyText(raw)).toBe('公开结论')
    const parts = appsReplyParts(appsReplyText(raw), { topicTitle: raw, modelLabel: raw, bot: { ...bot, signature: raw } }, useCard)
    expect(JSON.stringify(parts)).toContain('公开结论')
    expect(JSON.stringify(parts)).not.toMatch(/workmate-page|privateSource/)
  }
})
