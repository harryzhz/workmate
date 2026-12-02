import { parseIntOption, pollAuthJob, saveQrFromJob } from './cli-utils.mjs'

const AUTH_HELP = `用法：workmate auth <子命令> [选项]

子命令：
  status [--refresh]                                   查看飞书开放平台与用户 OAuth 授权状态
  open-platform login [--wait] [--qr-out <qr.png>]     发起飞书开放平台扫码登录
  open-platform logout                                 退出飞书开放平台登录态
  open-platform apps                                   列出开放平台名下可接入的飞书应用
  user login <botId> [--wait] [--qr-out <qr.png>]      发起指定数字伙伴的通讯录搜索用户授权
  user revoke <botId>                                  撤销指定数字伙伴的用户 OAuth 授权
  job <jobId> [--wait] [--qr-out <qr.png>]             查询或轮询认证/建应用异步任务状态
`

export async function handleAuthCommand({
  endpoint,
  positionals,
  flags,
  apiRequest,
  adminHeaders,
  printJson,
}) {
  const sub = positionals[1] || 'status'

  if (sub === 'help' || flags.help) {
    process.stdout.write(AUTH_HELP)
    return
  }

  if (sub === 'status') {
    const suffix = flags.refresh ? '?refresh=1' : ''
    printJson(
      await apiRequest(endpoint, 'GET', `/auth/status${suffix}`, undefined, adminHeaders()),
    )
    return
  }

  if (sub === 'open-platform') {
    const action = positionals[2] || 'apps'
    if (action === 'apps') {
      printJson(
        await apiRequest(endpoint, 'GET', '/auth/open-platform/apps', undefined, adminHeaders()),
      )
      return
    }
    if (action === 'logout') {
      printJson(
        await apiRequest(
          endpoint,
          'POST',
          '/auth/open-platform/logout',
          undefined,
          adminHeaders(),
          { retryOnReload: false },
        ),
      )
      return
    }
    if (action === 'login') {
      const started = await apiRequest(
        endpoint,
        'POST',
        '/auth/open-platform/login',
        undefined,
        adminHeaders(),
        { retryOnReload: false },
      )
      const job = started.job
      if (!flags.wait) {
        const qrPath = saveQrFromJob(job, flags['qr-out'])
        printJson({ ...started, ...(qrPath ? { qrPath } : {}) })
        return
      }
      const timeoutSec = parseIntOption(flags.timeout, 'timeout', { min: 5, max: 600 }) ?? 180
      const polled = await pollAuthJob({
        endpoint,
        apiRequest,
        adminHeaders,
        jobId: job.jobId,
        initialJob: job,
        qrOut: flags['qr-out'],
        timeoutSec,
      })
      const ok = !polled.timedOut && polled.job?.status === 'succeeded'
      printJson({ ok, ...polled })
      if (!ok) process.exitCode = 1
      return
    }
    throw new Error(`未知 auth open-platform 子命令 "${action}"（支持 login | logout | apps）`)
  }

  if (sub === 'user') {
    const action = positionals[2]
    const botId = String(positionals[3] || flags.bot || '').trim()
    if (!action || !botId) {
      throw new Error('用法：workmate auth user <login|revoke> <botId> [--wait] [--qr-out <qr.png>]')
    }
    if (action === 'revoke') {
      printJson(
        await apiRequest(
          endpoint,
          'DELETE',
          `/auth/user/${encodeURIComponent(botId)}`,
          undefined,
          adminHeaders(),
          { retryOnReload: false },
        ),
      )
      return
    }
    if (action === 'login') {
      const started = await apiRequest(
        endpoint,
        'POST',
        `/auth/user/${encodeURIComponent(botId)}/login`,
        undefined,
        adminHeaders(),
        { retryOnReload: false },
      )
      const job = started.job
      if (!flags.wait) {
        const qrPath = saveQrFromJob(job, flags['qr-out'])
        printJson({ ...started, ...(qrPath ? { qrPath } : {}) })
        return
      }
      const timeoutSec = parseIntOption(flags.timeout, 'timeout', { min: 5, max: 600 }) ?? 240
      const polled = await pollAuthJob({
        endpoint,
        apiRequest,
        adminHeaders,
        jobId: job.jobId,
        initialJob: job,
        qrOut: flags['qr-out'],
        timeoutSec,
      })
      const ok = !polled.timedOut && polled.job?.status === 'succeeded'
      printJson({ ok, ...polled })
      if (!ok) process.exitCode = 1
      return
    }
    throw new Error(`未知 auth user 子命令 "${action}"（支持 login | revoke）`)
  }

  if (sub === 'job') {
    const jobId = String(positionals[2] || '').trim()
    if (!jobId) throw new Error('用法：workmate auth job <jobId> [--wait] [--qr-out <qr.png>]')
    const data = await apiRequest(
      endpoint,
      'GET',
      `/auth/jobs/${encodeURIComponent(jobId)}`,
      undefined,
      adminHeaders(),
    )
    if (!flags.wait) {
      const qrPath = saveQrFromJob(data.job, flags['qr-out'])
      printJson({ ...data, ...(qrPath ? { qrPath } : {}) })
      return
    }
    const timeoutSec = parseIntOption(flags.timeout, 'timeout', { min: 5, max: 600 }) ?? 180
    const polled = await pollAuthJob({
      endpoint,
      apiRequest,
      adminHeaders,
      jobId,
      initialJob: data.job,
      qrOut: flags['qr-out'],
      timeoutSec,
    })
    const ok = !polled.timedOut && polled.job?.status === 'succeeded'
    printJson({ ok, ...polled })
    if (!ok) process.exitCode = 1
    return
  }

  throw new Error(`未知 auth 子命令 "${sub}"，运行 \`workmate auth help\` 查看帮助`)
}
