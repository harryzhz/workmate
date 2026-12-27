import { redactSecretsAndPiiPreservingWhitespace, stripCapabilityLinks } from '@workmate/channel-lark'
import { compilePage } from '@workmate/live/sandbox'

const privateValue = /launchToken|\b(?:cli|ou|oc|om|on)_[\da-z_-]{4,}|\/(?:Users|home|root|private|var|etc|tmp)\/|~\/|\b[a-z]:[\\/]|-----BEGIN [\w ]*PRIVATE KEY|\b(?:gh[pousr]_|github_pat_|xox[baprs]-)[\w-]+/i

function publishable(value: string) {
  return !privateValue.test(value) && redactSecretsAndPiiPreservingWhitespace(value) === value &&
    stripCapabilityLinks(value) === value
}

/** Only source is persisted. Recheck it on read. No guest code runs on the server. */
export function validatePage(html: string): string | undefined {
  return compilePage(html, publishable) ? html : undefined
}
