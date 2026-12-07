import type { IncomingMessage, ServerResponse } from 'node:http'
import { describe, expect, it } from 'vitest'
import {
  encodeBase64Url,
  isTopLevelDocumentNavigation,
  matchesAnyAllowedAuthority,
  matchesOriginAuthority,
  sendHtml,
  sendPlainText,
  singleHeader,
} from '../src/http-navigation-guard.js'

function createFakeReq(headers: Record<string, string | string[] | undefined>): IncomingMessage {
  return { headers } as IncomingMessage
}

function createFakeRes(): {
  readonly res: ServerResponse
  status: number
  headers: Record<string, string>
  body: string | undefined
} {
  const state: {
    status: number
    headers: Record<string, string>
    body: string | undefined
  } = {
    status: 0,
    headers: {},
    body: undefined,
  }
  const res = {
    writeHead(status: number, headers: Record<string, string>) {
      state.status = status
      state.headers = { ...headers }
      return res
    },
    end(chunk?: string) {
      state.body = chunk
      return res
    },
  } as unknown as ServerResponse
  return {
    res,
    get status() {
      return state.status
    },
    get headers() {
      return state.headers
    },
    get body() {
      return state.body
    },
  }
}

describe('http-navigation-guard', () => {
  it('encodes unpadded URL-safe Base64 and normalizes single headers', () => {
    expect(encodeBase64Url(Buffer.from([0xfb, 0xff, 0xfe]))).toBe('-__-')
    expect(singleHeader('  example.com  ')).toBe('example.com')
    expect(singleHeader(['a', 'b'])).toBeUndefined()
    expect(singleHeader(undefined)).toBeUndefined()
  })

  it('matches origin authorities strictly across single and multi-origin lists', () => {
    expect(matchesOriginAuthority('127.0.0.1:3980', 'http://127.0.0.1:3980')).toBe(true)
    expect(matchesOriginAuthority('127.0.0.1:3981', 'http://127.0.0.1:3980')).toBe(false)
    expect(matchesOriginAuthority('evil.example', 'http://127.0.0.1:3980')).toBe(false)
    expect(
      matchesAnyAllowedAuthority('console.example.test', [
        'http://127.0.0.1:3980',
        'https://console.example.test/workmate',
      ]),
    ).toBe(true)
    expect(matchesAnyAllowedAuthority(undefined, ['http://127.0.0.1:3980'])).toBe(false)
  })

  it('blocks non-navigation fetch/iframe probes while allowing top-level document navigations', () => {
    expect(
      isTopLevelDocumentNavigation(
        createFakeReq({ 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' }),
      ),
    ).toBe(true)
    expect(
      isTopLevelDocumentNavigation(
        createFakeReq({ origin: 'https://attacker.example', 'sec-fetch-mode': 'navigate' }),
      ),
    ).toBe(false)
    expect(
      isTopLevelDocumentNavigation(
        createFakeReq({ 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' }),
      ),
    ).toBe(false)
    expect(
      isTopLevelDocumentNavigation(
        createFakeReq({ 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe' }),
      ),
    ).toBe(false)
  })

  it('sends hardened plain-text and HTML security headers consistently', () => {
    const plain = createFakeRes()
    sendPlainText(plain.res, 403, 'forbidden\n', { allow: 'GET, HEAD' })
    expect(plain.status).toBe(403)
    expect(plain.headers['cache-control']).toBe('no-store')
    expect(plain.headers['referrer-policy']).toBe('no-referrer')
    expect(plain.headers['x-content-type-options']).toBe('nosniff')
    expect(plain.headers.allow).toBe('GET, HEAD')
    expect(plain.body).toBe('forbidden\n')

    const headHtml = createFakeRes()
    sendHtml(headHtml.res, 'HEAD', '<h1>ok</h1>', 200, {
      referrerPolicy: 'same-origin',
      contentSecurityPolicy: "default-src 'none'",
    })
    expect(headHtml.status).toBe(200)
    expect(headHtml.headers['x-frame-options']).toBe('DENY')
    expect(headHtml.headers['referrer-policy']).toBe('same-origin')
    expect(headHtml.headers['content-security-policy']).toBe("default-src 'none'")
    expect(headHtml.body).toBeUndefined()
  })
})
