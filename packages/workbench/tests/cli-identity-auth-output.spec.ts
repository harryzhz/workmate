import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { apiRequest, extractApiErrorDetail } from '../../cli/bin/workmate-helper.mjs'

const execFileAsync = promisify(execFile)
const here = fileURLToPath(new URL('.', import.meta.url))
const cliEntryPath = resolve(here, '../../cli/bin/workmate.mjs')

const tempDirs: string[] = []
const activeServers: Array<() => Promise<void>> = []

function makeTempDir(prefix = 'workmate-cli-err-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (activeServers.length > 0) {
    await activeServers.pop()!()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

async function startStubServer(
  handler: (req: IncomingMessage, body: Record<string, unknown>, res: ServerResponse) => void,
): Promise<{
  readonly baseUrl: string
  readonly dataDir: string
  readonly endpointFile: string
  readonly token: string
}> {
  const dataDir = makeTempDir()
  const token = 'test-cli-bearer-token-0123456789abcdef'
  const operatorToken = 'test-operator-token-0123456789abcdef0123456789'
  writeFileSync(join(dataDir, 'operator-token'), `${operatorToken}\n`, { mode: 0o600 })

  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      let body: Record<string, unknown> = {}
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (raw) {
        try {
          body = JSON.parse(raw) as Record<string, unknown>
        } catch {
          body = {}
        }
      }
      handler(req, body, res)
    })
  })

  await new Promise<void>((resolveReady) => {
    server.listen(0, '127.0.0.1', () => resolveReady())
  })
  activeServers.push(
    () =>
      new Promise<void>((resolveClose) => {
        server.close(() => resolveClose())
      }),
  )

  const addr = server.address()
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind stub HTTP server')
  }
  const baseUrl = `http://127.0.0.1:${addr.port}/api/workmate`
  const endpointFile = join(dataDir, 'cli-endpoint.json')
  writeFileSync(
    endpointFile,
    JSON.stringify({ apiBaseUrl: baseUrl, token, dataDir }, null, 2),
    { mode: 0o600 },
  )
  return { baseUrl, dataDir, endpointFile, token }
}

async function runWorkmateCli(
  endpointFile: string,
  args: readonly string[],
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    WORKMATE_ENDPOINT_FILE: endpointFile,
  }
  delete env.DSH_SESSION_ID
  delete env.WORKMATE_SESSION_ID
  delete env.CODEX_THREAD_ID
  delete env.CLAUDE_SESSION_ID
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [cliEntryPath, ...args], {
      env,
      timeout: 15_000,
    })
    return { exitCode: 0, stdout, stderr }
  } catch (err) {
    const failed = err as { code?: number; stdout?: string; stderr?: string }
    return {
      exitCode: typeof failed.code === 'number' ? failed.code : 1,
      stdout: String(failed.stdout ?? ''),
      stderr: String(failed.stderr ?? ''),
    }
  }
}

function sendJson(res: ServerResponse, status: number, payload: Record<string, unknown>): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(payload))
}

describe('CLI API error extraction and identity auth structured output', () => {
  it('extracts message, reason, nested error.message, and batch items summary cleanly', () => {
    expect(extractApiErrorDetail({ ok: false, error: 'direct error' })).toBe('direct error')
    expect(extractApiErrorDetail({ ok: false, error: { message: 'nested error' } })).toBe(
      'nested error',
    )
    expect(extractApiErrorDetail({ ok: false, message: 'probe-cli 未就绪：missing creds' })).toBe(
      'probe-cli 未就绪：missing creds',
    )
    expect(extractApiErrorDetail({ ok: false, reason: 'quota_exceeded' })).toBe('quota_exceeded')
    expect(
      extractApiErrorDetail({
        ok: false,
        items: [
          { ok: true, authorized: true, toolName: 'ok-cli', message: 'valid' },
          { ok: false, authorized: false, toolName: 'probe-cli', message: '未登录' },
          { kind: 'failed', toolName: 'other-cli', message: 'manifest invalid' },
        ],
      }),
    ).toBe('probe-cli: 未登录；other-cli: manifest invalid')
    expect(extractApiErrorDetail({ ok: false })).toBe('')
  })

  it('throws descriptive message instead of HTTP 200 when apiRequest receives { ok: false, message }', async () => {
    const stub = await startStubServer((req, _body, res) => {
      if (req.url?.endsWith('/custom/message-fail')) {
        sendJson(res, 200, { ok: false, message: 'probe-cli 未就绪：凭证不存在' })
        return
      }
      if (req.url?.endsWith('/custom/batch-fail')) {
        sendJson(res, 200, {
          ok: false,
          items: [
            { ok: true, authorized: true, toolName: 'ok-cli', message: 'ok' },
            { ok: false, authorized: false, toolName: 'probe-cli', message: '登录已过期' },
          ],
        })
        return
      }
      if (req.url?.endsWith('/custom/auth-401')) {
        sendJson(res, 401, { ok: false, message: 'token_mismatch' })
        return
      }
      sendJson(res, 404, { ok: false, error: 'not_found' })
    })

    const endpoint = { apiBaseUrl: stub.baseUrl, token: stub.token, dataDir: stub.dataDir }
    await expect(
      apiRequest(endpoint, 'POST', '/custom/message-fail', {}, undefined, { retryOnReload: false }),
    ).rejects.toThrow('probe-cli 未就绪：凭证不存在')
    await expect(
      apiRequest(endpoint, 'POST', '/custom/batch-fail', {}, undefined, { retryOnReload: false }),
    ).rejects.toThrow('probe-cli: 登录已过期')
    await expect(
      apiRequest(endpoint, 'GET', '/custom/auth-401', undefined, undefined, { retryOnReload: false }),
    ).rejects.toThrow(/HTTP 401 \(token_mismatch\)/)
  })

  it('prints structured JSON with exit code 1 for identity auth verify/complete/begin failures while keeping real errors on stderr', async () => {
    const stub = await startStubServer((req, body, res) => {
      const url = req.url ?? ''
      if (url.endsWith('/identity/members/u-demo0001/auth/verify')) {
        if (body.all === true) {
          sendJson(res, 200, {
            ok: false,
            unionId: 'on_demo_member',
            memberSlug: 'u-demo0001',
            items: [
              {
                ok: true,
                authorized: true,
                toolName: 'alpha-cli',
                status: 'authorized',
                message: 'alpha-cli 授权有效。',
              },
              {
                ok: false,
                authorized: false,
                toolName: 'probe-cli',
                status: 'expired',
                message: 'probe-cli 未就绪：No usable credentials were found.',
              },
            ],
            authorizedCount: 1,
            pendingCount: 0,
            failedCount: 1,
          })
          return
        }
        if (body.toolName === 'probe-cli') {
          sendJson(res, 200, {
            ok: false,
            authorized: false,
            unionId: 'on_demo_member',
            memberSlug: 'u-demo0001',
            toolName: 'probe-cli',
            status: 'expired',
            message: 'probe-cli 未就绪：No usable credentials were found.',
          })
          return
        }
        if (body.toolName === 'alpha-cli') {
          sendJson(res, 200, {
            ok: true,
            authorized: true,
            unionId: 'on_demo_member',
            memberSlug: 'u-demo0001',
            toolName: 'alpha-cli',
            status: 'authorized',
            message: 'alpha-cli 授权有效。',
          })
          return
        }
        if (body.toolName === 'missing-cli') {
          sendJson(res, 400, {
            ok: false,
            error: 'Identity tool "missing-cli" is not configured',
          })
          return
        }
        if (body.toolName === 'forbidden-cli') {
          sendJson(res, 403, {
            ok: false,
            error: 'console_admin required',
          })
          return
        }
      }

      if (url.endsWith('/identity/members/u-demo0001/auth/complete')) {
        sendJson(res, 400, {
          ok: false,
          authorized: false,
          unionId: 'on_demo_member',
          memberSlug: 'u-demo0001',
          toolName: 'alpha-cli',
          status: 'pending',
          message: '工具 "alpha-cli" 仍在等待浏览器确认授权，请先完成批准后重试。',
        })
        return
      }

      if (url.endsWith('/identity/members/u-demo0001/auth/begin')) {
        sendJson(res, 200, {
          ok: false,
          unionId: 'on_demo_member',
          memberSlug: 'u-demo0001',
          items: [
            {
              kind: 'failed',
              toolName: 'probe-cli',
              mode: 'plugin',
              message: 'plugin manifest failed',
            },
          ],
          startedCount: 0,
          alreadyAuthorizedCount: 0,
          linkedCount: 0,
          manualCount: 0,
          failedCount: 1,
        })
        return
      }

      sendJson(res, 404, { ok: false, error: `unexpected route: ${url}` })
    })

    // 1. Single-tool verify unauthorized -> structured JSON on stdout, exit 1, no "HTTP 200"
    const singleVerifyFail = await runWorkmateCli(stub.endpointFile, [
      'identity',
      'auth',
      'verify',
      '--member',
      'u-demo0001',
      '--tool',
      'probe-cli',
    ])
    expect(singleVerifyFail.exitCode).toBe(1)
    expect(singleVerifyFail.stderr.trim()).toBe('')
    expect(JSON.parse(singleVerifyFail.stdout)).toMatchObject({
      ok: false,
      authorized: false,
      toolName: 'probe-cli',
      status: 'expired',
      message: 'probe-cli 未就绪：No usable credentials were found.',
    })

    // 2. Single-tool verify authorized -> structured JSON on stdout, exit 0
    const singleVerifyOk = await runWorkmateCli(stub.endpointFile, [
      'identity',
      'auth',
      'verify',
      '--member',
      'u-demo0001',
      '--tool',
      'alpha-cli',
    ])
    expect(singleVerifyOk.exitCode).toBe(0)
    expect(JSON.parse(singleVerifyOk.stdout)).toMatchObject({
      ok: true,
      authorized: true,
      toolName: 'alpha-cli',
    })

    // 3. Batch verify --all with partial failure -> full items JSON on stdout, exit 1
    const batchVerify = await runWorkmateCli(stub.endpointFile, [
      'identity',
      'auth',
      'verify',
      '--member',
      'u-demo0001',
      '--all',
    ])
    expect(batchVerify.exitCode).toBe(1)
    expect(batchVerify.stderr.trim()).toBe('')
    expect(JSON.parse(batchVerify.stdout)).toMatchObject({
      ok: false,
      authorizedCount: 1,
      failedCount: 1,
      items: expect.arrayContaining([
        expect.objectContaining({ toolName: 'alpha-cli', authorized: true }),
        expect.objectContaining({
          toolName: 'probe-cli',
          authorized: false,
          message: 'probe-cli 未就绪：No usable credentials were found.',
        }),
      ]),
    })

    // 4. auth complete HTTP 400 pending domain outcome -> full JSON on stdout, exit 1
    const completePending = await runWorkmateCli(stub.endpointFile, [
      'identity',
      'auth',
      'complete',
      '--member',
      'u-demo0001',
      '--tool',
      'alpha-cli',
    ])
    expect(completePending.exitCode).toBe(1)
    expect(completePending.stderr.trim()).toBe('')
    expect(JSON.parse(completePending.stdout)).toMatchObject({
      ok: false,
      authorized: false,
      status: 'pending',
      message: expect.stringContaining('仍在等待浏览器确认授权'),
    })

    // 5. auth begin --all failure -> full items JSON on stdout, exit 1
    const beginAllFail = await runWorkmateCli(stub.endpointFile, [
      'identity',
      'auth',
      'begin',
      '--member',
      'u-demo0001',
      '--all',
    ])
    expect(beginAllFail.exitCode).toBe(1)
    expect(beginAllFail.stderr.trim()).toBe('')
    expect(JSON.parse(beginAllFail.stdout)).toMatchObject({
      ok: false,
      failedCount: 1,
      items: [expect.objectContaining({ toolName: 'probe-cli', kind: 'failed' })],
    })

    // 6. Genuine API validation error (400 with `error`) -> printed to stderr, stdout empty, exit 1
    const missingTool = await runWorkmateCli(stub.endpointFile, [
      'identity',
      'auth',
      'verify',
      '--member',
      'u-demo0001',
      '--tool',
      'missing-cli',
    ])
    expect(missingTool.exitCode).toBe(1)
    expect(missingTool.stdout.trim()).toBe('')
    expect(missingTool.stderr.trim()).toBe('Identity tool "missing-cli" is not configured')

    // 7. Genuine permission error (403) -> printed to stderr, stdout empty, exit 1
    const forbidden = await runWorkmateCli(stub.endpointFile, [
      'identity',
      'auth',
      'verify',
      '--member',
      'u-demo0001',
      '--tool',
      'forbidden-cli',
    ])
    expect(forbidden.exitCode).toBe(1)
    expect(forbidden.stdout.trim()).toBe('')
    expect(forbidden.stderr.trim()).toBe('console_admin required')
  })
})
