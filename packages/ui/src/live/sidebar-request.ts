export const PAGE_PATH = '/workmate-live'

// Default Fetch mode preserves the same-origin Origin header on WebKit.
// With mode 'same-origin' and no referrer, WebKit sends Origin: null.
export function pagePost(body: object, signal: AbortSignal, accept = 'application/json'): RequestInit {
  return {
    method: 'POST', credentials: 'omit', redirect: 'error', signal,
    referrerPolicy: 'no-referrer', cache: 'no-store',
    headers: { 'content-type': 'application/json', accept }, body: JSON.stringify(body),
  }
}
