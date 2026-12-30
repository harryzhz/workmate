import { AsyncLocalStorage } from 'node:async_hooks'
import { defaultHttpInstance, type HttpInstance } from '@larksuiteoapi/node-sdk'

interface RequestBudget {
  readonly signal: AbortSignal
  readonly deadlineMs: number
}
export type LarkContactRequest = RequestBudget

// Generated SDK methods discard extra request options. Scope the HTTP adapter
// (including a token POST on cache miss) without changing global Axios defaults.
export const contactRequest = new AsyncLocalStorage<LarkContactRequest>()
export const replyRequest = new AsyncLocalStorage<RequestBudget & { readonly sensitive?: true }>()

function requestOptions() {
  const contact = contactRequest.getStore()
  const request = contact ?? replyRequest.getStore()
  if (!request) return
  request.signal.throwIfAborted()
  const timeout = request.deadlineMs - Date.now()
  if (timeout <= 0) throw new Error(contact ? '通讯录身份核验超时' : '回复请求超时')
  return { signal: request.signal, timeout }
}

export function createLarkHttpInstance(): HttpInstance {
  // The SDK response interceptor unwraps Axios responses into the SDK HttpInstance contract.
  const http = defaultHttpInstance as HttpInstance
  return {
    ...http,
    request: options => http.request({ ...options, ...requestOptions() }),
    post: (url, data, options) => http.post(url, data, { ...options, ...requestOptions() }),
  }
}
