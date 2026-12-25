import { AsyncLocalStorage } from 'node:async_hooks'
import { defaultHttpInstance, type HttpInstance } from '@larksuiteoapi/node-sdk'

export interface LarkContactRequest {
  readonly signal: AbortSignal
  readonly deadlineMs: number
}

// The generated contact.user.get drops extra request options. Scope the SDK's
// HTTP adapter instead, including its token POST on a cache miss.
export const contactRequest = new AsyncLocalStorage<LarkContactRequest>()

function requestOptions() {
  const request = contactRequest.getStore()
  if (!request) return
  request.signal.throwIfAborted()
  const timeout = request.deadlineMs - Date.now()
  if (timeout <= 0) throw new Error('通讯录身份核验超时')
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
