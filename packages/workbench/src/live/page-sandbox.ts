import { isPagePublic } from '@workmate/live/page-privacy'
import { compilePage } from '@workmate/live/sandbox'

/** Only source is persisted. Recheck it on read. No guest code runs on the server. */
export function validatePage(html: string): string | undefined {
  return compilePage(html, isPagePublic) ? html : undefined
}
