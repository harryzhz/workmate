import { expect, it } from 'vitest'
import { BotExperimentalConfigSchema, buildDefaultNewBotSettings, LarkGroupConfigSchema } from '../src/types.js'

it('leaves legacy bots off and preserves explicit opt-in', () => {
  expect(BotExperimentalConfigSchema.parse({}).live).toBe(false)
  expect(BotExperimentalConfigSchema.parse({ live: true }).live).toBe(true)
  expect(BotExperimentalConfigSchema.safeParse({ live: 'yes' }).success).toBe(false)
})

it('never opts new or existing partners into sharing drafts implicitly', () => {
  expect(buildDefaultNewBotSettings().experimental.livePreview).toBe(false)
  expect(BotExperimentalConfigSchema.parse({ live: true }).livePreview).toBe(false)
  expect(BotExperimentalConfigSchema.parse({ livePreview: true })).toMatchObject({ live: false, livePreview: true })
  expect(BotExperimentalConfigSchema.safeParse({ livePreview: 'true' }).success).toBe(false)
  const legacy = { key: 'demo:room', botId: 'demo', chatId: 'room', liveEnabled: 'on' }
  expect(LarkGroupConfigSchema.parse(legacy).livePreviewEnabled).toBe('inherit')
  expect(LarkGroupConfigSchema.safeParse({ ...legacy, livePreviewEnabled: true }).success).toBe(false)
})
