import { expect, it } from 'vitest'
import { BotExperimentalConfigSchema } from '../src/types.js'

it('leaves legacy bots off and preserves explicit opt-in', () => {
  expect(BotExperimentalConfigSchema.parse({}).live).toBe(false)
  expect(BotExperimentalConfigSchema.parse({ live: true }).live).toBe(true)
  expect(BotExperimentalConfigSchema.safeParse({ live: 'yes' }).success).toBe(false)
})
