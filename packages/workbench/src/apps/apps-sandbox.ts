import { isAppsPublic } from '@workmate/apps/apps-privacy'
import { compileApps } from '@workmate/apps/sandbox'

/** Only source is persisted. Recheck it on read. No guest code runs on the server. */
export function validateApps(html: string): string | undefined {
  return compileApps(html, isAppsPublic) ? html : undefined
}
