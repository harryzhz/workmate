import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { LarkBotConfig } from '@workmate/channel-lark'
import { MemberIdentityService, type SandboxCommandRunner } from '../src/identity/index.js'
import { handleIdentitySlashAuth } from '../src/identity/slash-auth.js'
import { BridgeDatabase } from '../src/storage/database.js'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wm-slash-auth-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeTestBot(): LarkBotConfig {
  return {
    id: 'bot-alpha',
    name: 'Alpha',
    enabled: true,
    larkAppId: 'cli_test_alpha',
    larkAppSecret: 'test-secret-value',
    workingDir: '/Users/demo/project',
    agentPreset: 'codex',
    dmPolicy: 'open',
    groupPolicy: 'open',
    allowedUsers: [],
    allowedUserProfiles: [],
    adminUsers: ['ou_admin_1'],
    adminUserProfiles: [],
    cotEnabled: false,
    cotToolResultEnabled: false,
  } as LarkBotConfig
}

function createService(commandRunner?: SandboxCommandRunner) {
  const workmateHome = makeTempDir()
  const dataDir = join(workmateHome, 'workmate')
  const db = new BridgeDatabase(join(dataDir, 'workmate.db'))
  const service = new MemberIdentityService({
    db,
    workmateHome,
    dataDir,
    endpointFile: join(dataDir, 'cli-endpoint.json'),
    ...(commandRunner ? { commandRunner } : {}),
  })
  return { db, service }
}

describe('handleIdentitySlashAuth behavior contracts', () => {
  it('enforces pre-flight guards for uninitialized service, disabled sandbox, bots, unknown member, and disabled member', async () => {
    const bot = makeTestBot()
    const replies: string[] = []
    const reply = async (text: string) => {
      replies.push(text)
    }

    // 1. Uninitialized service
    await handleIdentitySlashAuth(undefined, {
      bot,
      isGroupChat: false,
      senderOpenId: 'ou_alex',
      senderUnionId: 'on_alex',
      senderType: 'user',
      args: 'status',
      reply,
    })
    expect(replies.at(-1)).toContain('未初始化成员身份沙箱服务')

    const { db, service } = createService()
    try {
      // 2. Sandbox disabled
      await handleIdentitySlashAuth(service, {
        bot,
        isGroupChat: false,
        senderOpenId: 'ou_alex',
        senderUnionId: 'on_alex',
        senderType: 'user',
        args: 'status',
        reply,
      })
      expect(replies.at(-1)).toContain('尚未开启成员身份沙箱')

      service.updateConfig({ enabled: true })

      // 3. Non-human sender rejected
      await handleIdentitySlashAuth(service, {
        bot,
        isGroupChat: true,
        senderOpenId: 'ou_other_bot',
        senderUnionId: 'on_other_bot',
        senderType: 'bot',
        args: 'status',
        reply,
      })
      expect(replies.at(-1)).toContain('仅允许真人成员')

      // 4. Missing canonical identity rejected
      await handleIdentitySlashAuth(service, {
        bot,
        isGroupChat: false,
        senderType: 'user',
        args: 'status',
        reply,
      })
      expect(replies.at(-1)).toContain('无法识别你的飞书成员身份')

      // 5. Disabled member rejected
      service.ensureMember({ unionId: 'on_disabled', displayName: 'Sam', status: 'disabled' })
      await handleIdentitySlashAuth(service, {
        bot,
        isGroupChat: false,
        senderOpenId: 'ou_disabled',
        senderUnionId: 'on_disabled',
        senderType: 'user',
        args: 'status',
        reply,
      })
      expect(replies.at(-1)).toContain('已被管理员停用')
    } finally {
      service.dispose()
      db.close()
    }
  })

  it('handles help, git default/list/set/rm without leaking plain email, and status summary', async () => {
    const { db, service } = createService()
    try {
      service.updateConfig({ enabled: true })
      const bot = makeTestBot()
      const replies: string[] = []
      const run = (args: string) =>
        handleIdentitySlashAuth(service, {
          bot,
          isGroupChat: true,
          senderOpenId: 'ou_alex',
          senderUnionId: 'on_alex',
          senderName: 'Alex Chen',
          senderType: 'user',
          args,
          reply: async (t) => {
            replies.push(t)
          },
        })

      await run('help')
      expect(replies.at(-1)).toContain('/auth all')
      expect(replies.at(-1)).toContain('/auth git list')

      // Default git identity update must NOT echo plain email
      await run('git AlexChen alex.chen@example.com')
      expect(replies.at(-1)).toContain('已更新你本人沙箱的默认 Git 提交身份')
      expect(replies.at(-1)).toContain('AlexChen')
      expect(replies.at(-1)).not.toContain('alex.chen@example.com')

      // Missing args usage hints
      await run('git AlexOnly')
      expect(replies.at(-1)).toContain('用法：/auth git <提交者姓名> <提交者邮箱>')
      await run('git set only-two-args')
      expect(replies.at(-1)).toContain('用法：/auth git set <规则名>')
      await run('git rm')
      expect(replies.at(-1)).toContain('用法：/auth git rm <规则名>')

      // Add remote + gitdir rules and verify masked list output
      await run('git set oss https://github.com/example/** AlexOSS oss@example.com')
      expect(replies.at(-1)).toContain('[remote: https://github.com/example/**]')
      expect(replies.at(-1)).not.toContain('oss@example.com')

      await run('git set local-repo /Users/demo/repo AlexLocal local@example.com')
      expect(replies.at(-1)).toContain('[gitdir: /Users/demo/repo]')

      await run('git list')
      const listReply = replies.at(-1)!
      expect(listReply).toContain('AlexChen（已配置邮箱）')
      expect(listReply).toContain('oss [remote: https://github.com/example/**]')
      expect(listReply).not.toContain('alex.chen@example.com')
      expect(listReply).not.toContain('oss@example.com')

      await run('status')
      expect(replies.at(-1)).toContain('作者：AlexChen，另含 2 条仓库覆盖规则')

      // Remove existing and non-existing rule
      await run('git rm oss')
      expect(replies.at(-1)).toContain('已删除本人 Git 覆盖规则「oss」')
      await run('git rm nonexistent')
      expect(replies.at(-1)).toContain('未找到名为「nonexistent」')
    } finally {
      service.dispose()
      db.close()
    }
  })

  it('handles verify, complete, reset, and single-tool begin DM guard/error paths', async () => {
    let toolAuthorized = false
    const runner: SandboxCommandRunner = async (cmd, args) => {
      if (cmd === 'demo-cli' && args.includes('--begin')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            verification_url: 'https://auth.example.com/demo?c=1234',
            user_code: '1234',
            complete_token: 'tok-1',
          }),
          stderr: '',
        }
      }
      if (cmd === 'demo-cli' && args.includes('--complete')) {
        toolAuthorized = true
        return { exitCode: 0, stdout: JSON.stringify({ user: 'alex' }), stderr: '' }
      }
      if (cmd === 'demo-cli' && args.includes('--status')) {
        return toolAuthorized
          ? { exitCode: 0, stdout: JSON.stringify({ user: 'alex' }), stderr: '' }
          : { exitCode: 1, stdout: '', stderr: 'not logged in' }
      }
      return { exitCode: 1, stdout: '', stderr: 'unsupported' }
    }

    const { db, service } = createService(runner)
    try {
      service.updateConfig({
        enabled: true,
        tools: [
          {
            name: 'demo-cli',
            enabled: true,
            mode: 'isolated-home',
            requireAuth: true,
            isolateHome: true,
            authBeginArgs: ['auth', '--begin'],
            authCompleteArgs: ['auth', '--complete', '${TOKEN}'],
            authStatusArgs: ['auth', '--status'],
          },
        ],
      })
      const bot = makeTestBot()
      const replies: string[] = []
      const run = (
        args: string,
        opts?: { isGroupChat?: boolean; sendDirectMessage?: (openId: string, text: string) => Promise<void> },
      ) =>
        handleIdentitySlashAuth(service, {
          bot,
          isGroupChat: opts?.isGroupChat ?? false,
          senderOpenId: 'ou_alex',
          senderUnionId: 'on_alex',
          senderName: 'Alex Chen',
          senderType: 'user',
          args,
          reply: async (t) => {
            replies.push(t)
          },
          ...(opts?.sendDirectMessage ? { sendDirectMessage: opts.sendDirectMessage } : {}),
        })

      // 1. `/auth complete` with nothing pending
      await run('complete')
      expect(replies.at(-1)).toContain('当前没有待完成（pending）的工具授权')

      // 2. Group chat without sendDirectMessage refuses to leak private URL into group
      await run('begin demo-cli', { isGroupChat: true })
      expect(replies.at(-1)).toContain('安全限制：个人授权链接不会发送到群聊')
      expect(replies.at(-1)).not.toContain('https://auth.example.com')

      // 3. Complete + verify single & batch
      await run('complete demo-cli')
      expect(replies.at(-1)).toContain('demo-cli')

      await run('verify demo-cli')
      expect(replies.at(-1)).toContain('demo-cli')

      await run('verify all')
      expect(replies.at(-1)).toContain('全部工具授权校验结果')
      expect(replies.at(-1)).toContain('成功 1')

      // 4. Unknown tool error formatting for begin / complete / verify
      await run('unknown-tool')
      expect(replies.at(-1)).toContain('发起 "unknown-tool" 授权失败')
      await run('complete unknown-tool')
      expect(replies.at(-1)).toContain('完成授权失败')
      await run('verify unknown-tool')
      expect(replies.at(-1)).toContain('校验授权失败')

      // 5. Reset single tool and full sandbox
      await run('reset demo-cli')
      expect(replies.at(-1)).toContain('已清空你本人沙箱中 "demo-cli" 的凭证与授权记录')
      await run('reset')
      expect(replies.at(-1)).toContain('已清空你本人沙箱的全部凭证与授权记录')
    } finally {
      service.dispose()
      db.close()
    }
  })
})
