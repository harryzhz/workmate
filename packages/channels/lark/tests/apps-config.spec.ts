import { expect, it } from 'vitest'
import { BotExperimentalConfigSchema, buildDefaultNewBotSettings, LarkGroupConfigSchema, resolveEffectiveAppsEnabled } from '../src/types.js'

const room = { key: 'demo:room', botId: 'demo', chatId: 'room' }

it('requires an Apps opt-in and does not interpret retired keys as grants', () => {
  const old = BotExperimentalConfigSchema.parse({ live: true, livePreview: true })
  expect(old).toMatchObject({ apps: false, appsPreview: false })
  expect(old).not.toHaveProperty('live')
  expect(old).not.toHaveProperty('livePreview')
  const group = LarkGroupConfigSchema.parse({ ...room, liveEnabled: 'on', livePreviewEnabled: 'on' })
  expect(group).toMatchObject({ appsEnabled: 'inherit', appsPreviewEnabled: 'inherit' })
  expect(group).not.toHaveProperty('liveEnabled')
  expect(group).not.toHaveProperty('livePreviewEnabled')
  expect(resolveEffectiveAppsEnabled({ experimental: old }, group)).toBe(false)
  expect(BotExperimentalConfigSchema.safeParse({ apps: 'yes' }).success).toBe(false)
})

it.each([true, false])('inherits the bot switch (%s) unless overridden by that group', apps => {
  const bot = { experimental: BotExperimentalConfigSchema.parse({ apps }) }
  expect(resolveEffectiveAppsEnabled(bot)).toBe(apps)
  expect(resolveEffectiveAppsEnabled(bot, { appsEnabled: 'inherit' })).toBe(apps)
  expect(resolveEffectiveAppsEnabled(bot, { appsEnabled: 'on' })).toBe(true)
  expect(resolveEffectiveAppsEnabled(bot, { appsEnabled: 'off' })).toBe(false)
})

it('never opts new or existing partners into sharing drafts implicitly', () => {
  expect(buildDefaultNewBotSettings().experimental).toMatchObject({ apps: false, appsPreview: false })
  expect(BotExperimentalConfigSchema.parse({ apps: true }).appsPreview).toBe(false)
  expect(BotExperimentalConfigSchema.parse({ appsPreview: true })).toMatchObject({ apps: false, appsPreview: true })
  expect(BotExperimentalConfigSchema.safeParse({ appsPreview: 'true' }).success).toBe(false)
  const group = { ...room, appsEnabled: 'on' }
  expect(LarkGroupConfigSchema.parse(group).appsPreviewEnabled).toBe('inherit')
  expect(LarkGroupConfigSchema.safeParse({ ...group, appsPreviewEnabled: true }).success).toBe(false)
})
