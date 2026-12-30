import type { StreamingAppsFrame } from './stream-apps.js'

export const APPS_FORMAT = 'html-sandbox-v1'
export const APPS_REGISTRATION_MS = 5000
export const APPS_DELIVERY_MS = 60_000
export const APPS_PREVIEW_TTL_MS = 120_000
export const MAX_APPS_BYTES = 49_152
// The script-free wire representation can grow through HTML entity escaping.
export const MAX_PROGRAM_ANSWER = 131_072

export interface AppsResponse {
  pending?: boolean
  draft?: StreamingAppsFrame
  generation?: string
  expires?: number
  apps?: { format: typeof APPS_FORMAT; html: string; expires: number }
  unavailable?: boolean
  unpublished?: boolean
  error?: string
}
