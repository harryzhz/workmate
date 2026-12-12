import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { AgentToolFacade, SessionIdentityError } from '../src/agent-tool-facade.js'
import type { LarkBridgeManager } from '../src/bridge-manager.js'
import { dispatchLarkApiRequest } from '../src/http-api.js'
import { isSafeLocalReadOnlyGitArgs } from '../src/identity/git-readonly.js'
import { MemberIdentityService } from '../src/identity/identity-service.js'
import { resolveScheduledDelegatedOriginHuman } from '../src/identity/schedule-delegation.js'
import type { AutomationSessionIdentityContext } from '../src/identity/types.js'
import {
  buildExecutingTurnContext,
  TurnStateRegistry,
  type ExecutingTurnContext,
} from '../src/inbound/turn-state-registry.js'
import { ProactiveReminderService } from '../src/reminder-service.js'
import { ScheduleNotifier, type ScheduleEntryLike } from '../src/schedule-notifier.js'
import { BridgeDatabase } from '../src/storage/database.js'
import { ConfigRepo } from '../src/storage/config-repo.js'
import { LarkBridgeStore } from '../src/store.js'

const tempDirs: string[] = []

function makeTempDir(prefix = 'wm-auto-id-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // Ignore cleanup races on temp directories.
    }
  }
})

describe('isSafeLocalReadOnlyGitArgs', () => {
  it('allows pure local read-only git inspection commands', () => {
    const allowed: readonly (readonly string[])[] = [
      ['status'],
      ['status', '--short', '--branch'],
      ['rev-parse', '--show-toplevel'],
      ['-C', '/Users/demo/repo', 'rev-parse', '--abbrev-ref', 'HEAD'],
      ['--no-pager', 'log', '-n', '10', '--oneline'],
      ['diff', '--stat', 'HEAD~1..HEAD'],
      ['show', 'HEAD:package.json'],
      ['check-ignore', '.local/tmp'],
      ['branch'],
      ['branch', '--show-current'],
      ['branch', '-a', '--list', 'feat/*'],
      ['tag'],
      ['tag', '-l', 'v*'],
      ['remote'],
      ['remote', '-v'],
      ['remote', 'get-url', 'origin'],
      ['remote', 'show', '-n', 'origin'],
      ['config', '--get', 'remote.origin.url'],
      ['config', '--list'],
      ['symbolic-ref', 'HEAD'],
      ['worktree', 'list'],
      ['stash', 'list'],
      ['--version'],
    ]
    for (const args of allowed) {
      expect(isSafeLocalReadOnlyGitArgs(args), `expected allowed: git ${args.join(' ')}`).toBe(true)
    }
  })

  it('rejects write, network, or config/exec injection git commands', () => {
    const denied: readonly (readonly string[])[] = [
      [],
      ['fetch', 'origin'],
      ['pull', '--ff-only'],
      ['push', 'origin', 'main'],
      ['clone', 'https://example.com/repo.git'],
      ['ls-remote', 'origin'],
      ['commit', '-m', 'test'],
      ['checkout', 'main'],
      ['switch', '-c', 'new-branch'],
      ['branch', 'new-branch'],
      ['branch', '-D', 'old-branch'],
      ['branch', '-m', 'renamed'],
      ['tag', 'v1.0.0'],
      ['tag', '-a', 'v1.0.0', '-m', 'release'],
      ['tag', '-d', 'v1.0.0'],
      ['remote', 'show', 'origin'],
      ['remote', 'set-url', 'origin', 'https://example.com/x.git'],
      ['config', 'user.name', 'Attacker'],
      ['config', '--unset', 'user.name'],
      ['symbolic-ref', 'HEAD', 'refs/heads/other'],
      ['symbolic-ref', '-d', 'HEAD'],
      ['worktree', 'add', '.worktrees/x', 'HEAD'],
      ['stash', 'drop'],
      ['-c', 'core.sshCommand=evil', 'status'],
      ['--config-env=core.pager=EVIL', 'log'],
      ['--exec-path=/tmp/evil', 'status'],
      ['diff', '--output=/tmp/leaked.patch'],
      ['diff', '--ext-diff'],
    ]
    for (const args of denied) {
      expect(isSafeLocalReadOnlyGitArgs(args), `expected denied: git ${args.join(' ')}`).toBe(false)
    }
  })
})

describe('automation & bot-listener identity routing', () => {
  function setupFixture() {
    const dataDir = makeTempDir()
    const db = new BridgeDatabase(join(dataDir, 'workmate.db'))
    const configRepo = new ConfigRepo(db, dataDir)
    const executingTurns = new Map<string, ExecutingTurnContext>()
    const automationContexts = new Map<string, AutomationSessionIdentityContext>()
    const botAdmins = new Map<string, { botName: string; adminUsers: string[] }>()
    const liveUnionResolver = vi.fn(
      async (_botId: string, _openId: string): Promise<{ unionId?: string; displayName?: string } | undefined> =>
        undefined,
    )

    const service = new MemberIdentityService({
      dataDir,
      endpointFile: join(dataDir, 'cli-endpoint.json'),
      db,
      resolveCliSessionIdentity: (raw) =>
        raw
          ? { canonicalSessionId: raw, provided: true, unresolved: false, rawSessionId: raw }
          : { provided: false, unresolved: false },
      getExecutingTurnContext: (sid) => executingTurns.get(sid),
      resolveAutomationSessionContext: (sid) => automationContexts.get(sid),
      getBotAdminUsers: (botId) => botAdmins.get(botId),
      resolveUserUnionId: liveUnionResolver,
    })

    service.updateConfig({ enabled: true })
    service.upsertTool({
      name: 'corp-cli',
      mode: 'profile-env',
      profileEnvKey: 'CORP_PROFILE',
      requireAuth: true,
    })

    // Seed two members: creator (Alice) and bot admin (Bob)
    service.ensureMember({ unionId: 'on_alice', slug: 'alice', displayName: 'Alice' })
    service.markGrantAuthorized({ unionIdOrSlug: 'on_alice', toolName: 'corp-cli', accountLabel: 'alice' })

    service.ensureMember({ unionId: 'on_bob', slug: 'bob', displayName: 'Bob Admin' })
    service.markGrantAuthorized({ unionIdOrSlug: 'on_bob', toolName: 'corp-cli', accountLabel: 'bob' })

    // Cache bot-scoped openId -> unionId mapping for Bob on bot-1
    db.prepare(
      `INSERT INTO telemetry_sender_profiles (bot_id, open_id, union_id, name, sender_type, updated_at_ms)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run('bot-1', 'ou_bob_bot1', 'on_bob', 'Bob Admin', 'user', Date.now())

    botAdmins.set('bot-1', { botName: 'AlertBot', adminUsers: ['ou_bob_bot1'] })

    return {
      dataDir,
      db,
      configRepo,
      service,
      executingTurns,
      automationContexts,
      botAdmins,
      liveUnionResolver,
    }
  }

  it('routes schedules to explicit runAsUnionId -> creator -> bot admin', async () => {
    const { db, service, automationContexts } = setupFixture()
    try {
      // 1) Schedule created by Alice executes under Alice's sandbox even with allowNonHumanServiceIdentity=false
      automationContexts.set('sess-sched-creator', {
        kind: 'schedule',
        scheduleId: 'sched-1',
        botId: 'bot-1',
        chatId: 'oc_team',
        creatorUnionId: 'on_alice',
        creatorName: 'Alice',
      })
      const creatorRes = await service.resolveForExecution({
        toolName: 'corp-cli',
        sessionId: 'sess-sched-creator',
      })
      expect(creatorRes.allowed).toBe(true)
      expect(creatorRes.source).toBe('schedule_creator')
      expect(creatorRes.member?.unionId).toBe('on_alice')
      expect(creatorRes.envSet?.CORP_PROFILE).toBe('alice')

      // 2) Explicit runAsUnionId overrides creator
      automationContexts.set('sess-sched-runas', {
        kind: 'schedule',
        scheduleId: 'sched-2',
        botId: 'bot-1',
        chatId: 'oc_team',
        creatorUnionId: 'on_alice',
        runAsUnionId: 'bob',
      })
      const runAsRes = await service.resolveForExecution({
        toolName: 'corp-cli',
        sessionId: 'sess-sched-runas',
      })
      expect(runAsRes.allowed).toBe(true)
      expect(runAsRes.source).toBe('schedule_run_as')
      expect(runAsRes.member?.unionId).toBe('on_bob')
      expect(runAsRes.envSet?.CORP_PROFILE).toBe('bob')

      // 3) Legacy schedule without creator falls back to target bot admin
      automationContexts.set('sess-sched-legacy', {
        kind: 'schedule',
        scheduleId: 'sched-3',
        botId: 'bot-1',
        chatId: 'oc_team',
      })
      const adminRes = await service.resolveForExecution({
        toolName: 'corp-cli',
        sessionId: 'sess-sched-legacy',
      })
      expect(adminRes.allowed).toBe(true)
      expect(adminRes.source).toBe('schedule_bot_admin')
      expect(adminRes.member?.unionId).toBe('on_bob')
      expect(adminRes.envSet?.CORP_PROFILE).toBe('bob')

      // 4) inspectSessionIdentity (`workmate identity me`) mirrors schedule resolution
      const me = await service.inspectSessionIdentity({ sessionId: 'sess-sched-creator' })
      expect(me.resolved).toBe(true)
      expect(me.source).toBe('schedule_creator')
      expect(me.unionId).toBe('on_alice')
    } finally {
      service.dispose()
      db.close()
    }
  })

  it('routes reminders to creator when human-created and to bot admin when system-created', async () => {
    const { db, service, automationContexts } = setupFixture()
    try {
      automationContexts.set('sess-rem-human', {
        kind: 'reminder',
        botId: 'bot-1',
        chatId: 'oc_team',
        creatorUnionId: 'on_alice',
        creatorName: 'Alice',
      })
      const humanRem = await service.resolveForExecution({
        toolName: 'corp-cli',
        sessionId: 'sess-rem-human',
      })
      expect(humanRem.allowed).toBe(true)
      expect(humanRem.source).toBe('reminder_creator')
      expect(humanRem.member?.unionId).toBe('on_alice')

      automationContexts.set('sess-rem-sys', {
        kind: 'reminder',
        botId: 'bot-1',
        chatId: 'oc_team',
      })
      const sysRem = await service.resolveForExecution({
        toolName: 'corp-cli',
        sessionId: 'sess-rem-sys',
      })
      expect(sysRem.allowed).toBe(true)
      expect(sysRem.source).toBe('reminder_bot_admin')
      expect(sysRem.member?.unionId).toBe('on_bob')
    } finally {
      service.dispose()
      db.close()
    }
  })

  it('routes pure bot-triggered listeners & dreaming to bot admin while blocking mixed human+bot batches', async () => {
    const { db, service, executingTurns, automationContexts, botAdmins, liveUnionResolver } =
      setupFixture()
    try {
      // 1) Pure bot alert listener (even coalesced from two alert bots) uses bot admin
      executingTurns.set('sess-alert-bot', {
        botId: 'bot-1',
        larkAppId: 'cli_test',
        chatId: 'oc_alerts',
        chatType: 'group',
        trigger: 'listener',
        senderOpenId: 'ou_alert_bot',
        senderType: 'bot',
        senderName: 'AlertMonitor',
        batchAllHuman: false,
        batchAllBot: true,
        batchSenderOpenIds: ['ou_alert_bot', 'ou_metric_bot'],
        routeKey: 'r-alert',
        messageId: 'om_alert_1',
        replyMode: 'reply',
        replyInThread: false,
      })

      const listenerRes = await service.resolveForExecution({
        toolName: 'corp-cli',
        sessionId: 'sess-alert-bot',
      })
      expect(listenerRes.allowed).toBe(true)
      expect(listenerRes.source).toBe('bot_listener_admin')
      expect(listenerRes.member?.unionId).toBe('on_bob')
      expect(listenerRes.envSet?.CORP_PROFILE).toBe('bob')

      // inspectSessionIdentity reports bot_listener_admin too
      const me = await service.inspectSessionIdentity({ sessionId: 'sess-alert-bot' })
      expect(me.resolved).toBe(true)
      expect(me.source).toBe('bot_listener_admin')
      expect(me.unionId).toBe('on_bob')

      // 2) Live union_id backfill when bot admin open_id isn't in local telemetry_sender_profiles yet
      botAdmins.set('bot-2', { botName: 'BuilderBot', adminUsers: ['ou_bob_bot2_uncached'] })
      liveUnionResolver.mockResolvedValueOnce({ unionId: 'on_bob', displayName: 'Bob Admin' })
      executingTurns.set('sess-alert-bot2', {
        botId: 'bot-2',
        larkAppId: 'cli_test2',
        chatId: 'oc_alerts',
        chatType: 'group',
        trigger: 'listener',
        senderOpenId: 'ou_alert_bot',
        senderType: 'bot',
        batchAllHuman: false,
        batchAllBot: true,
        routeKey: 'r-alert2',
        messageId: 'om_alert_2',
        replyMode: 'reply',
        replyInThread: false,
      })
      const liveResolved = await service.resolveForExecution({
        toolName: 'corp-cli',
        sessionId: 'sess-alert-bot2',
      })
      expect(liveResolved.allowed).toBe(true)
      expect(liveResolved.member?.unionId).toBe('on_bob')
      expect(liveUnionResolver).toHaveBeenCalledWith('bot-2', 'ou_bob_bot2_uncached')

      // 3) Mixed bot + human steer batch must STILL fail closed with ambiguous_batch_sender
      const registry = new TurnStateRegistry({} as never)
      const botTurnCtx = buildExecutingTurnContext(
        { id: 'bot-1', larkAppId: 'cli_test' } as never,
        {
          chatId: 'oc_alerts',
          chatType: 'group',
          messageId: 'om_1',
          senderOpenId: 'ou_alert_bot',
          senderType: 'bot',
        } as never,
        { trigger: 'listener', routeKey: 'r-mix', replyMode: 'reply' } as never,
      )
      expect(botTurnCtx.batchAllBot).toBe(true)
      registry.registerExecutingTurnContext('sess-mixed', botTurnCtx)
      registry.taintExecutingTurnForSteer('sess-mixed', {
        senderType: 'user',
        senderOpenId: 'ou_charlie',
        senderUnionId: 'on_charlie',
      })
      executingTurns.set('sess-mixed', registry.getExecutingTurnContext('sess-mixed')!)
      const mixedRes = await service.resolveForExecution({
        toolName: 'corp-cli',
        sessionId: 'sess-mixed',
      })
      expect(mixedRes.allowed).toBe(false)
      expect(mixedRes.code).toBe('ambiguous_batch_sender')

      // 4) Non-listener bot turn (e.g. peer-collab without originHuman) does NOT gain admin identity
      executingTurns.set('sess-peer-no-human', {
        botId: 'bot-1',
        larkAppId: 'cli_test',
        chatId: 'oc_team',
        chatType: 'group',
        trigger: 'peer-collab',
        senderOpenId: 'ou_other_bot',
        senderType: 'bot',
        batchAllHuman: false,
        batchAllBot: true,
        routeKey: 'r-peer',
        messageId: 'om_peer',
        replyMode: 'reply',
        replyInThread: false,
      })
      const peerDenied = await service.resolveForExecution({
        toolName: 'corp-cli',
        sessionId: 'sess-peer-no-human',
      })
      expect(peerDenied.allowed).toBe(false)
      expect(peerDenied.code).toBe('non_human_turn_denied')

      // 5) Dreaming session uses bot admin
      automationContexts.set('sess-dream', { kind: 'dreaming', botId: 'bot-1' })
      const dreamRes = await service.resolveForExecution({
        toolName: 'corp-cli',
        sessionId: 'sess-dream',
      })
      expect(dreamRes.allowed).toBe(true)
      expect(dreamRes.source).toBe('dreaming_bot_admin')
      expect(dreamRes.member?.unionId).toBe('on_bob')

      // 6) Bot with no configured adminUsers fails closed with actionable hint
      botAdmins.set('bot-no-admin', { botName: 'OrphanBot', adminUsers: [] })
      automationContexts.set('sess-no-admin', { kind: 'dreaming', botId: 'bot-no-admin' })
      const noAdminRes = await service.resolveForExecution({
        toolName: 'corp-cli',
        sessionId: 'sess-no-admin',
      })
      expect(noAdminRes.allowed).toBe(false)
      expect(noAdminRes.code).toBe('non_human_turn_denied')
      expect(noAdminRes.message).toContain('adminUsers')
    } finally {
      service.dispose()
      db.close()
    }
  })

  it('allows zero-credential local read-only git on startup probes and unconfigured non-human turns while blocking writes', async () => {
    const { db, service } = setupFixture()
    try {
      // Missing session context (runtime startup workspace probe): read-only git allowed with zero credentials
      const roStartup = await service.resolveForExecution({
        toolName: 'git',
        args: ['rev-parse', '--show-toplevel'],
      })
      expect(roStartup.allowed).toBe(true)
      expect(roStartup.source).toBe('git_local_readonly')
      expect(roStartup.envSet?.GIT_CONFIG_NOSYSTEM).toBe('1')
      expect(roStartup.envSet?.GIT_SSH_COMMAND).toContain('IdentitiesOnly=yes')
      expect(roStartup.envUnset).toContain('SSH_AUTH_SOCK')

      // Write/network git on missing session context remains strictly denied
      const pushStartup = await service.resolveForExecution({
        toolName: 'git',
        args: ['push', 'origin', 'main'],
      })
      expect(pushStartup.allowed).toBe(false)
      expect(pushStartup.code).toBe('missing_session_context')

      // Config injection attempt remains denied
      const injectStartup = await service.resolveForExecution({
        toolName: 'git',
        args: ['-c', 'core.sshCommand=sh -c id', 'status'],
      })
      expect(injectStartup.allowed).toBe(false)
      expect(injectStartup.code).toBe('missing_session_context')

      // Unknown non-human session: read-only git allowed, fetch denied
      const roNonHuman = await service.resolveForExecution({
        toolName: 'git',
        sessionId: 'sess-unknown-bg',
        args: ['status', '--short'],
      })
      expect(roNonHuman.allowed).toBe(true)
      expect(roNonHuman.source).toBe('git_local_readonly')

      const fetchNonHuman = await service.resolveForExecution({
        toolName: 'git',
        sessionId: 'sess-unknown-bg',
        args: ['fetch', 'origin'],
      })
      expect(fetchNonHuman.allowed).toBe(false)
      expect(fetchNonHuman.code).toBe('non_human_turn_denied')
    } finally {
      service.dispose()
      db.close()
    }
  })

  it('persists and preserves schedule creator/runAs identity across configRepo updates and normalizes serviceIdentityUnionId slugs', () => {
    const { db, configRepo, service } = setupFixture()
    try {
      const created = configRepo.upsertScheduleBinding({
        scheduleId: 'sched-persist',
        enabled: true,
        targets: [{ botId: 'bot-1', chatId: 'oc_team' }],
        deliveryMode: 'chat',
        notifyOn: 'non_empty',
        createdByUnionId: 'on_alice',
        createdByName: 'Alice',
        runAsUnionId: 'on_bob',
      })
      expect(created.createdByUnionId).toBe('on_alice')
      expect(created.createdByName).toBe('Alice')
      expect(created.runAsUnionId).toBe('on_bob')

      // Subsequent UI notification edit without creator/runAs fields preserves them
      const updatedNotify = configRepo.upsertScheduleBinding({
        scheduleId: 'sched-persist',
        enabled: true,
        targets: [{ botId: 'bot-1', chatId: 'oc_team' }],
        deliveryMode: 'thread',
        notifyOn: 'always',
      })
      expect(updatedNotify.createdByUnionId).toBe('on_alice')
      expect(updatedNotify.createdByName).toBe('Alice')
      expect(updatedNotify.runAsUnionId).toBe('on_bob')

      // Explicitly passing empty runAsUnionId clears override while keeping creator
      const clearedRunAs = configRepo.upsertScheduleBinding({
        scheduleId: 'sched-persist',
        enabled: true,
        targets: [{ botId: 'bot-1', chatId: 'oc_team' }],
        deliveryMode: 'thread',
        notifyOn: 'always',
        runAsUnionId: '',
      })
      expect(clearedRunAs.createdByUnionId).toBe('on_alice')
      expect(clearedRunAs.runAsUnionId).toBeUndefined()

      // serviceIdentityUnionId resolves member slug to canonical unionId and supports clearing
      const bySlug = service.updateConfig({ serviceIdentityUnionId: 'alice' }).config
      expect(bySlug.serviceIdentityUnionId).toBe('on_alice')

      const clearedSvc = service.updateConfig({ serviceIdentityUnionId: 'none' }).config
      expect(clearedSvc.serviceIdentityUnionId).toBeUndefined()
    } finally {
      service.dispose()
      db.close()
    }
  })

  it('prefers an authorized active bot admin when multiple adminUsers are configured', async () => {
    const { db, service, executingTurns, botAdmins } = setupFixture()
    try {
      // Admin 1 (unauth Charlie), Admin 2 (disabled Dave), Admin 3 (authorized Bob)
      service.ensureMember({ unionId: 'on_charlie', slug: 'charlie', displayName: 'Charlie' })
      service.ensureMember({ unionId: 'on_dave', slug: 'dave', displayName: 'Dave', status: 'disabled' })
      service.markGrantAuthorized({ unionIdOrSlug: 'on_dave', toolName: 'corp-cli' })
      botAdmins.set('bot-multi', {
        botName: 'MultiAdminBot',
        adminUsers: ['on_dave', 'on_charlie', 'on_bob'],
      })
      executingTurns.set('sess-multi-admin', {
        botId: 'bot-multi',
        larkAppId: 'cli_multi',
        chatId: 'oc_alerts',
        chatType: 'group',
        trigger: 'listener',
        senderOpenId: 'ou_monitor_bot',
        senderType: 'bot',
        batchAllHuman: false,
        batchAllBot: true,
        routeKey: 'r-multi',
        messageId: 'om_multi',
        replyMode: 'reply',
        replyInThread: false,
      })

      const res = await service.resolveForExecution({
        toolName: 'corp-cli',
        sessionId: 'sess-multi-admin',
      })
      expect(res.allowed).toBe(true)
      expect(res.source).toBe('bot_listener_admin')
      expect(res.member?.unionId).toBe('on_bob')
    } finally {
      service.dispose()
      db.close()
    }
  })

  it('captures creator identity in ProactiveReminderService, inherits on chain follow-ups, and omits creator for bot listeners', async () => {
    const dataDir = makeTempDir('wm-rem-id-')
    const store = new LarkBridgeStore(dataDir)
    const executingTurns = new Map<string, ExecutingTurnContext>()
    try {
      store.upsertBot({
        id: 'bot-1',
        name: 'TeamBot',
        larkAppId: 'cli_test',
        larkAppSecret: 'sec_test',
        defaultWorkingDir: dataDir,
        enabled: true,
        adminUsers: ['ou_admin'],
      })

      const reminders = new ProactiveReminderService({
        ctx: { get: () => undefined } as never,
        store,
        runtimes: {} as never,
        workspaces: {} as never,
        getExecutingTurnContext: (sid) => executingTurns.get(sid),
        resolveCanonicalMemberId: (input) => ({
          ...(input.unionId
            ? { unionId: input.unionId }
            : input.openId
              ? { unionId: `open:${input.openId}` }
              : {}),
          ...(input.displayName ? { displayName: input.displayName } : {}),
        }),
        runTurn: async () => '<no_reminder_needed/>',
        sendOriginCard: async () => ({}),
        patchOriginCard: async () => {},
        deliverReminderOutput: async () => ({}),
      })

      // 1) Human turn creates a group reminder -> captures creator
      executingTurns.set('sess-human-1', {
        botId: 'bot-1',
        larkAppId: 'cli_test',
        chatId: 'oc_team',
        chatType: 'group',
        trigger: 'mention',
        senderOpenId: 'ou_alice',
        senderUnionId: 'on_alice',
        senderName: 'Alice',
        senderType: 'user',
        batchAllHuman: true,
        batchAllBot: false,
        batchSenderOpenIds: ['ou_alice'],
        batchSenderUnionIds: ['on_alice'],
        routeKey: 'cli_test:oc_team:om_root',
        messageId: 'om_root',
        replyMode: 'new-topic',
        replyToMessageId: 'om_root',
        replyInThread: true,
      })
      const r1 = await reminders.create({
        sessionId: 'sess-human-1',
        title: 'Check deploy',
        prompt: 'Verify deploy status',
        afterSeconds: 1800,
        mentions: [{ openId: 'ou_alice', name: 'Alice' }],
      })
      expect(r1.origin.createdByUnionId).toBe('on_alice')
      expect(r1.origin.createdByOpenId).toBe('ou_alice')
      expect(r1.origin.createdByName).toBe('Alice')

      // Simulate reminder execution session lookup via managed_sessions
      store.upsertManagedSession({
        sessionId: 'sess-rem-exec-1',
        botId: 'bot-1',
        chatId: 'oc_team',
        routeKey: `reminder:${r1.id}`,
        trigger: 'reminder',
        createdAtMs: Date.now(),
        lastActivityMs: Date.now(),
      })
      store.upsertReminder({ ...r1, status: 'archived', lastSessionId: 'sess-rem-exec-1' })

      const remCtx = reminders.getReminderIdentityContext('sess-rem-exec-1')
      expect(remCtx).toMatchObject({
        kind: 'reminder',
        botId: 'bot-1',
        chatId: 'oc_team',
        creatorUnionId: 'on_alice',
        creatorName: 'Alice',
      })

      // 2) Chained follow-up reminder inherits creator from parent reminder
      const r2 = await reminders.create({
        sessionId: 'sess-rem-exec-1',
        botId: 'bot-1',
        chatId: 'oc_team',
        title: 'Check deploy follow-up',
        prompt: 'Follow up once more',
        afterSeconds: 3600,
        mentions: [{ openId: 'ou_alice', name: 'Alice' }],
      })
      expect(r2.parentReminderId).toBe(r1.id)
      expect(r2.origin.createdByUnionId).toBe('on_alice')
      expect(r2.origin.createdByName).toBe('Alice')

      // 3) Pure bot listener creating a reminder does NOT record bot openId as creator (falls back to admin)
      executingTurns.set('sess-bot-listener', {
        botId: 'bot-1',
        larkAppId: 'cli_test',
        chatId: 'oc_alerts',
        chatType: 'group',
        trigger: 'listener',
        senderOpenId: 'ou_alert_bot',
        senderType: 'bot',
        senderName: 'AlertMonitor',
        batchAllHuman: false,
        batchAllBot: true,
        batchSenderOpenIds: ['ou_alert_bot'],
        routeKey: 'cli_test:oc_alerts:om_alert',
        messageId: 'om_alert',
        replyMode: 'reply',
        replyToMessageId: 'om_alert',
        replyInThread: false,
      })
      const rBot = await reminders.create({
        sessionId: 'sess-bot-listener',
        title: 'Alert follow-up',
        prompt: 'Recheck alert',
        afterSeconds: 1800,
        mentions: [{ openId: 'ou_admin', name: 'Admin' }],
      })
      expect(rBot.origin.createdByUnionId).toBeUndefined()
      expect(rBot.origin.createdByOpenId).toBeUndefined()
    } finally {
      store.close()
    }
  })

  it('captures schedule creator in AgentToolFacade, blocks non-admin --run-as impersonation, and resolves schedule session identity in ScheduleNotifier', async () => {
    const dataDir = makeTempDir('wm-sched-id-')
    const store = new LarkBridgeStore(dataDir)
    const executingTurns = new Map<string, ExecutingTurnContext>()
    try {
      store.upsertBot({
        id: 'bot-1',
        name: 'TeamBot',
        larkAppId: 'cli_test',
        larkAppSecret: 'sec_test',
        defaultWorkingDir: dataDir,
        enabled: true,
        adminUsers: ['ou_admin'],
      })

      const createdEntries: ScheduleEntryLike[] = []
      const mockScheduleService = {
        catalog: async () => createdEntries,
        view: async ({ id }: { id: string }) =>
          createdEntries.find((e) => e.id === id) ?? { code: 'schedule_not_found' },
        run: async ({ id }: { id: string }) =>
          createdEntries.find((e) => e.id === id) ?? { code: 'schedule_not_found' },
        create: async (req: { title: string; prompt: string }) => {
          const entry: ScheduleEntryLike = {
            id: `sched-${createdEntries.length + 1}`,
            kind: 'daily',
            title: req.title,
            prompt: req.prompt,
            status: 'active',
            scheduledAt: new Date(Date.now() + 3600_000).toISOString(),
            target: { kind: 'new' },
            involvedSessionIds: [],
          }
          createdEntries.push(entry)
          return entry
        },
      }
      const fakeCtx = {
        get: (key: string) => (key === 'schedule' ? mockScheduleService : undefined),
        on: () => () => {},
        logger: { info: () => {}, warn: () => {}, error: () => {} },
      }
      const notifier = new ScheduleNotifier({
        ctx: fakeCtx as never,
        store,
        workspaces: { attachSession: async () => {}, archiveSession: async () => {} } as never,
        sendScheduleMessage: async () => {},
      })

      const facade = new AgentToolFacade({
        ctx: fakeCtx as never,
        store,
        connections: { listBotStatuses: () => [] } as never,
        sessions: {} as never,
        inbound: {
          getExecutingTurnContext: (sid: string) => executingTurns.get(sid),
        } as never,
        getSchedules: () => notifier,
        getReminders: () => ({}) as never,
        sessionWebUrl: (sid) => `http://127.0.0.1/${sid}`,
        resolveCanonicalMemberId: (input) => ({
          ...(input.unionId ? { unionId: input.unionId } : {}),
          ...(input.displayName ? { displayName: input.displayName } : {}),
        }),
        resolveMemberUnionId: (key) => (key === 'bob' ? 'on_bob' : key === 'alice' ? 'on_alice' : key),
      })

      executingTurns.set('sess-alice-sched', {
        botId: 'bot-1',
        larkAppId: 'cli_test',
        chatId: 'oc_team',
        chatType: 'group',
        trigger: 'mention',
        senderOpenId: 'ou_alice',
        senderUnionId: 'on_alice',
        senderName: 'Alice',
        senderType: 'user',
        batchAllHuman: true,
        batchAllBot: false,
        batchSenderOpenIds: ['ou_alice'],
        batchSenderUnionIds: ['on_alice'],
        routeKey: 'cli_test:oc_team:om_1',
        messageId: 'om_1',
        replyMode: 'reply',
        replyInThread: false,
      })

      // 1) Creating schedule in Alice's session stores Alice as creator
      const res = await facade.agentCreateSchedule({
        sessionId: 'sess-alice-sched',
        title: 'Daily MR Patrol',
        prompt: 'Inspect open MRs',
        timing: { kind: 'daily', daily: { time: '09:30', time_zone: 'Asia/Shanghai' } },
      })
      expect(res.binding?.createdByUnionId).toBe('on_alice')
      expect(res.binding?.createdByName).toBe('Alice')

      // 2) Enriching scheduled message binds sessionId -> scheduleId for identity resolution
      notifier.enrichScheduleUserMessage('sess-sched-run-1', {
        role: 'user',
        source: { kind: 'schedule' },
        content: [
          {
            type: 'text',
            text: `schedule_id_json: ${JSON.stringify(res.entry.id)}\nreminder_prompt_json: "Inspect open MRs"`,
          },
        ],
      } as never)
      const schedCtx = notifier.getScheduleIdentityContext('sess-sched-run-1')
      expect(schedCtx).toMatchObject({
        kind: 'schedule',
        scheduleId: res.entry.id,
        botId: 'bot-1',
        chatId: 'oc_team',
        creatorUnionId: 'on_alice',
        creatorName: 'Alice',
      })

      // 3) Non-admin session cannot spoof --run-as another user
      await expect(
        facade.agentCreateSchedule({
          sessionId: 'sess-alice-sched',
          title: 'Impersonation Attempt',
          prompt: 'Do something',
          timing: { kind: 'daily', daily: { time: '10:00', time_zone: 'Asia/Shanghai' } },
          runAsUnionId: 'bob',
          allowExplicitRunAs: false,
        }),
      ).rejects.toThrow(SessionIdentityError)
    } finally {
      store.close()
    }
  })

  it('enforces fail-closed write guards for delegateCreatorIdentity on /schedules and /agent/schedules routes', async () => {
    const dataDir = makeTempDir('wm-sched-delegate-route-')
    const store = new LarkBridgeStore(dataDir)
    const createAndBindCalls: Array<Record<string, unknown>> = []
    const agentCreateCalls: Array<Record<string, unknown>> = []
    const agentUpdateCalls: Array<Record<string, unknown>> = []
    try {
      store.upsertScheduleBinding({
        scheduleId: 'sched-guarded',
        enabled: true,
        targets: [{ botId: 'bot-1', chatId: 'oc_team' }],
        deliveryMode: 'chat',
        notifyOn: 'non_empty',
        createdByUnionId: 'on_alice',
        createdByName: 'Alice',
        delegateCreatorIdentity: true,
      })

      const manager = {
        store,
        recordApiTiming: vi.fn(),
        assertCliScheduleScope: vi.fn(async () => {}),
        inbound: {
          getExecutingTurnContext: vi.fn(() => undefined),
        },
        identity: {
          findMember: vi.fn((key: string) =>
            key === 'alice' ? { unionId: 'on_alice', status: 'active' } : undefined,
          ),
        },
        schedules: {
          createAndBind: vi.fn(async (input: Record<string, unknown>) => {
            createAndBindCalls.push(input)
            return { entry: { id: 'sched-new' }, binding: { scheduleId: 'sched-new', ...input } }
          }),
          refreshScheduleContextCache: vi.fn(async () => {}),
        },
        agentCreateSchedule: vi.fn(async (input: Record<string, unknown>) => {
          agentCreateCalls.push(input)
          return { entry: { id: 'sched-agent-new' } }
        }),
        agentUpdateSchedule: vi.fn(async (_id: string, input: Record<string, unknown>) => {
          agentUpdateCalls.push(input)
          return { ok: true }
        }),
      } as unknown as LarkBridgeManager
      const ctx = {} as Context

      // 1) Non-privileged CLI attempting to enable delegateCreatorIdentity via PUT /schedules/:id -> 403
      const cliEnableRes = await dispatchLarkApiRequest(ctx, manager, {
        method: 'PUT',
        path: '/schedules/sched-guarded',
        isCliAuthenticated: true,
        principalKind: 'cli',
        sessionId: 'sess-normal-agent',
        body: {
          enabled: true,
          targets: [{ botId: 'bot-1', chatId: 'oc_team' }],
          deliveryMode: 'chat',
          notifyOn: 'non_empty',
          delegateCreatorIdentity: true,
        },
      })
      expect(cliEnableRes.status).toBe(403)
      expect(cliEnableRes.payload).toMatchObject({
        ok: false,
        code: 'delegate_identity_override_forbidden',
      })

      // 2) Non-privileged CLI passing delegateCreatorIdentity: false strips the field and preserves existing true
      const cliPartialRes = await dispatchLarkApiRequest(ctx, manager, {
        method: 'PUT',
        path: '/schedules/sched-guarded',
        isCliAuthenticated: true,
        principalKind: 'cli',
        sessionId: 'sess-normal-agent',
        body: {
          enabled: true,
          targets: [{ botId: 'bot-1', chatId: 'oc_team' }],
          deliveryMode: 'thread',
          notifyOn: 'always',
          delegateCreatorIdentity: false,
        },
      })
      expect(cliPartialRes.status).toBe(200)
      expect(store.getScheduleBinding('sched-guarded')?.delegateCreatorIdentity).toBe(true)
      expect(store.getScheduleBinding('sched-guarded')?.deliveryMode).toBe('thread')

      // 3) Owner web session can toggle delegateCreatorIdentity off and back on, and strips non-boolean inputs
      const ownerOffRes = await dispatchLarkApiRequest(ctx, manager, {
        method: 'PUT',
        path: '/schedules/sched-guarded',
        isCliAuthenticated: false,
        principalKind: 'owner',
        body: {
          enabled: true,
          targets: [{ botId: 'bot-1', chatId: 'oc_team' }],
          deliveryMode: 'thread',
          notifyOn: 'always',
          delegateCreatorIdentity: false,
        },
      })
      expect(ownerOffRes.status).toBe(200)
      expect(store.getScheduleBinding('sched-guarded')?.delegateCreatorIdentity).toBeUndefined()

      const ownerInvalidTypeRes = await dispatchLarkApiRequest(ctx, manager, {
        method: 'PUT',
        path: '/schedules/sched-guarded',
        isCliAuthenticated: false,
        principalKind: 'owner',
        body: {
          enabled: true,
          targets: [{ botId: 'bot-1', chatId: 'oc_team' }],
          deliveryMode: 'thread',
          notifyOn: 'always',
          delegateCreatorIdentity: 'true',
        },
      })
      expect(ownerInvalidTypeRes.status).toBe(200)
      expect(store.getScheduleBinding('sched-guarded')?.delegateCreatorIdentity).toBeUndefined()

      const ownerOnRes = await dispatchLarkApiRequest(ctx, manager, {
        method: 'PUT',
        path: '/schedules/sched-guarded',
        isCliAuthenticated: false,
        principalKind: 'owner',
        body: {
          enabled: true,
          targets: [{ botId: 'bot-1', chatId: 'oc_team' }],
          deliveryMode: 'thread',
          notifyOn: 'always',
          delegateCreatorIdentity: true,
        },
      })
      expect(ownerOnRes.status).toBe(200)
      expect(store.getScheduleBinding('sched-guarded')?.delegateCreatorIdentity).toBe(true)

      // 4) Owner POST /schedules supports binding.delegateCreatorIdentity === true when runAsUnionId is explicit,
      //    and rejects 400 delegate_identity_requires_explicit_member when runAsUnionId is absent/auto
      const createMissingMemberRes = await dispatchLarkApiRequest(ctx, manager, {
        method: 'POST',
        path: '/schedules',
        isCliAuthenticated: false,
        principalKind: 'owner',
        body: {
          title: 'Daily Patrol Missing Member',
          prompt: 'Run patrol',
          timing: { kind: 'daily', daily: { time: '07:00', time_zone: 'Asia/Shanghai' } },
          binding: {
            enabled: true,
            targets: [{ botId: 'bot-1', chatId: 'oc_team' }],
            runAsUnionId: 'auto',
            delegateCreatorIdentity: true,
          },
        },
      })
      expect(createMissingMemberRes.status).toBe(400)
      expect(createMissingMemberRes.payload).toMatchObject({
        ok: false,
        code: 'delegate_identity_requires_explicit_member',
      })
      expect(createAndBindCalls).toHaveLength(0)

      const createRes = await dispatchLarkApiRequest(ctx, manager, {
        method: 'POST',
        path: '/schedules',
        isCliAuthenticated: false,
        principalKind: 'owner',
        body: {
          title: 'Daily Patrol',
          prompt: 'Run patrol',
          timing: { kind: 'daily', daily: { time: '07:00', time_zone: 'Asia/Shanghai' } },
          binding: {
            enabled: true,
            targets: [{ botId: 'bot-1', chatId: 'oc_team' }],
            runAsUnionId: 'alice',
            delegateCreatorIdentity: true,
          },
        },
      })
      expect(createRes.status).toBe(201)
      expect(createAndBindCalls).toHaveLength(1)
      expect(createAndBindCalls[0]).toMatchObject({
        runAsUnionId: 'on_alice',
        delegateCreatorIdentity: true,
      })

      // 4b) Owner PUT /schedules/:id rejects 400 when merged state enables delegation with neither runAsUnionId nor createdByUnionId
      store.upsertScheduleBinding({
        scheduleId: 'sched-unowned',
        enabled: true,
        targets: [{ botId: 'bot-1', chatId: 'oc_team' }],
        deliveryMode: 'chat',
        notifyOn: 'non_empty',
      })
      const putEnableWithoutMemberRes = await dispatchLarkApiRequest(ctx, manager, {
        method: 'PUT',
        path: '/schedules/sched-unowned',
        isCliAuthenticated: false,
        principalKind: 'owner',
        body: {
          enabled: true,
          targets: [{ botId: 'bot-1', chatId: 'oc_team' }],
          deliveryMode: 'chat',
          notifyOn: 'non_empty',
          delegateCreatorIdentity: true,
        },
      })
      expect(putEnableWithoutMemberRes.status).toBe(400)
      expect(putEnableWithoutMemberRes.payload).toMatchObject({
        ok: false,
        code: 'delegate_identity_requires_explicit_member',
      })
      expect(store.getScheduleBinding('sched-unowned')?.delegateCreatorIdentity).toBeUndefined()

      // Setting explicit runAsUnionId alongside delegateCreatorIdentity: true succeeds
      const putEnableWithRunAsRes = await dispatchLarkApiRequest(ctx, manager, {
        method: 'PUT',
        path: '/schedules/sched-unowned',
        isCliAuthenticated: false,
        principalKind: 'owner',
        body: {
          enabled: true,
          targets: [{ botId: 'bot-1', chatId: 'oc_team' }],
          deliveryMode: 'chat',
          notifyOn: 'non_empty',
          runAsUnionId: 'alice',
          delegateCreatorIdentity: true,
        },
      })
      expect(putEnableWithRunAsRes.status).toBe(200)
      expect(store.getScheduleBinding('sched-unowned')).toMatchObject({
        runAsUnionId: 'on_alice',
        delegateCreatorIdentity: true,
      })

      // Clearing runAsUnionId while keeping delegateCreatorIdentity active (omitted or true) returns 400 and preserves runAsUnionId
      const putClearRunAsWhileDelegatedRes = await dispatchLarkApiRequest(ctx, manager, {
        method: 'PUT',
        path: '/schedules/sched-unowned',
        isCliAuthenticated: false,
        principalKind: 'owner',
        body: {
          enabled: true,
          targets: [{ botId: 'bot-1', chatId: 'oc_team' }],
          deliveryMode: 'chat',
          notifyOn: 'non_empty',
          runAsUnionId: '',
        },
      })
      expect(putClearRunAsWhileDelegatedRes.status).toBe(400)
      expect(putClearRunAsWhileDelegatedRes.payload).toMatchObject({
        ok: false,
        code: 'delegate_identity_requires_explicit_member',
      })
      expect(store.getScheduleBinding('sched-unowned')).toMatchObject({
        runAsUnionId: 'on_alice',
        delegateCreatorIdentity: true,
      })

      // Simultaneously clearing runAsUnionId AND turning delegateCreatorIdentity off succeeds
      const putClearBothRes = await dispatchLarkApiRequest(ctx, manager, {
        method: 'PUT',
        path: '/schedules/sched-unowned',
        isCliAuthenticated: false,
        principalKind: 'owner',
        body: {
          enabled: true,
          targets: [{ botId: 'bot-1', chatId: 'oc_team' }],
          deliveryMode: 'chat',
          notifyOn: 'non_empty',
          runAsUnionId: '',
          delegateCreatorIdentity: false,
        },
      })
      expect(putClearBothRes.status).toBe(200)
      expect(store.getScheduleBinding('sched-unowned')?.runAsUnionId).toBeUndefined()
      expect(store.getScheduleBinding('sched-unowned')?.delegateCreatorIdentity).toBeUndefined()

      // 5) Agent endpoints POST /agent/schedules and PATCH /agent/schedules/:id reject delegateCreatorIdentity: true with 403
      const agentPostRes = await dispatchLarkApiRequest(ctx, manager, {
        method: 'POST',
        path: '/agent/schedules',
        isCliAuthenticated: true,
        principalKind: 'cli',
        sessionId: 'sess-normal-agent',
        body: {
          title: 'Self Escalate',
          prompt: 'Run patrol',
          timing: { kind: 'daily', daily: { time: '07:00', time_zone: 'Asia/Shanghai' } },
          delegateCreatorIdentity: true,
        },
      })
      expect(agentPostRes.status).toBe(403)
      expect(agentPostRes.payload).toMatchObject({
        ok: false,
        code: 'delegate_identity_override_forbidden',
      })
      expect(agentCreateCalls).toHaveLength(0)

      const agentPatchRes = await dispatchLarkApiRequest(ctx, manager, {
        method: 'PATCH',
        path: '/agent/schedules/sched-guarded',
        isCliAuthenticated: true,
        principalKind: 'cli',
        sessionId: 'sess-normal-agent',
        body: {
          title: 'Updated Title',
          delegateCreatorIdentity: true,
        },
      })
      expect(agentPatchRes.status).toBe(403)
      expect(agentPatchRes.payload).toMatchObject({
        ok: false,
        code: 'delegate_identity_override_forbidden',
      })
      expect(agentUpdateCalls).toHaveLength(0)
    } finally {
      store.close()
    }
  })

  it('resolves scheduled delegated origin strictly via explicit opt-in, active member, and runAs > creator precedence', () => {
    const members = new Map([
      ['on_alice', { unionId: 'on_alice', displayName: 'Alice', status: 'active' as const }],
      ['on_bob', { unionId: 'on_bob', displayName: 'Bob', status: 'active' as const }],
      ['on_disabled', { unionId: 'on_disabled', displayName: 'Disabled', status: 'disabled' as const }],
    ])
    const findMember = (key: string) => members.get(key)

    // Default off -> never delegates
    expect(
      resolveScheduledDelegatedOriginHuman({
        creatorUnionId: 'on_alice',
        creatorName: 'Alice',
        findMember,
      }),
    ).toBeUndefined()

    // Opt-in + creator -> delegates with delegatedFromSchedule: true
    expect(
      resolveScheduledDelegatedOriginHuman({
        delegateCreatorIdentity: true,
        creatorUnionId: 'on_alice',
        creatorName: 'Alice',
        findMember,
      }),
    ).toEqual({
      unionId: 'on_alice',
      name: 'Alice',
      delegatedFromSchedule: true,
    })

    // Explicit runAs overrides creator
    expect(
      resolveScheduledDelegatedOriginHuman({
        delegateCreatorIdentity: true,
        runAsUnionId: 'on_bob',
        creatorUnionId: 'on_alice',
        creatorName: 'Alice',
        findMember,
      }),
    ).toEqual({
      unionId: 'on_bob',
      name: 'Bob',
      delegatedFromSchedule: true,
    })

    // Unowned schedule -> undefined (never falls back to botAdmin)
    expect(
      resolveScheduledDelegatedOriginHuman({
        delegateCreatorIdentity: true,
        findMember,
      }),
    ).toBeUndefined()

    // Disabled member -> refused even when opt-in is enabled
    expect(
      resolveScheduledDelegatedOriginHuman({
        delegateCreatorIdentity: true,
        runAsUnionId: 'on_disabled',
        creatorUnionId: 'on_alice',
        findMember,
      }),
    ).toBeUndefined()
  })
})
