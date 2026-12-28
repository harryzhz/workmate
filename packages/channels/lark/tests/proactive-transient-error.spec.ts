import { describe, expect, it } from 'vitest'
import {
  MAX_REMINDER_TRANSIENT_RETRIES,
  TRANSIENT_RETRY_DELAY_MS,
  isTransientReminderError,
} from '../src/index.js'

describe('isTransientReminderError', () => {
  it('exposes conservative retry bounds (max 1 retry, 2-minute delay)', () => {
    expect(MAX_REMINDER_TRANSIENT_RETRIES).toBe(1)
    expect(TRANSIENT_RETRY_DELAY_MS).toBe(120_000)
  })

  it('classifies upstream 429/rate-limit, 5xx overload, and transient network/timeout errors as retryable', () => {
    const retryable: unknown[] = [
      new Error('429 ModelAccountTpmRateLimitExceeded'),
      new Error('Request failed with status code 429: Too Many Requests'),
      new Error('upstream rate limit exceeded'),
      new Error('TPM quota exceeded for account'),
      new Error('RPM limit exceeded'),
      new Error('HTTP 502 Bad Gateway'),
      new Error('503 Service Unavailable'),
      new Error('504 Gateway Timeout'),
      new Error('API overloaded_error: please retry'),
      Object.assign(new Error('read failed'), { code: 'ECONNRESET' }),
      new Error('connect ETIMEDOUT 198.51.100.1:443'),
      new Error('connect ECONNREFUSED 127.0.0.1:8080'),
      new Error('write EPIPE'),
      new Error('getaddrinfo EAI_AGAIN api.example.com'),
      new Error('socket hang up'),
      new TypeError('fetch failed'),
      new Error('network timeout while contacting provider'),
      new Error('request timed out after 30000ms'),
      { status: 429, message: 'throttled' },
      { response: { status: 503, data: { message: 'backend busy' } } },
      new Error('wrapped', { cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) }),
    ]

    for (const err of retryable) {
      expect(isTransientReminderError(err), String(err)).toBe(true)
    }
  })

  it('rejects 4xx client/auth/config/business errors and empty or unknown errors (fail-closed)', () => {
    const nonRetryable: unknown[] = [
      null,
      undefined,
      '',
      new Error('400 Bad Request'),
      new Error('401 Unauthorized'),
      new Error('403 Forbidden'),
      new Error('404 Not Found: model not found'),
      new Error('invalid_api_key provided'),
      new Error('permission denied for workspace'),
      new Error('context length exceeded: 200000 tokens'),
      new Error('invalid argument: prompt is empty'),
      new Error('database constraint failed'),
      new Error('本轮执行已被手动停止'),
      { status: 401, message: 'unauthorized' },
      { status: 400, message: 'bad request (retry after 429ms)' },
      { response: { status: 403 }, message: 'request timed out' },
      new Error('401 Unauthorized while retrying 503'),
    ]

    for (const err of nonRetryable) {
      expect(isTransientReminderError(err), String(err)).toBe(false)
    }
  })

  it('keeps status and code precedence while preferring permanent signals in combined text', () => {
    expect(isTransientReminderError({ status: 503, message: 'Permission denied' })).toBe(true)
    expect(isTransientReminderError({ code: 'ECONNRESET', message: 'Invalid argument' })).toBe(true)
    expect(isTransientReminderError({ code: 'InvalidParameter', message: 'Service unavailable' })).toBe(false)
    expect(isTransientReminderError(new Error('Service unavailable', { cause: new Error('Permission denied') }))).toBe(false)
  })

  it('handles cyclic error causes without infinite recursion', () => {
    const cyclic: Record<string, unknown> = { message: 'unknown local error' }
    cyclic.cause = cyclic
    expect(isTransientReminderError(cyclic)).toBe(false)
  })
})
