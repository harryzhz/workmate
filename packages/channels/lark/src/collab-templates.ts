import type { CollabPeerEntry, GroupCollabConfig } from './peer-collab-types.js'

export type CollabTeamCategory = 'engineering' | 'operations' | 'research'

export interface CollabTeamRoleTemplate {
  readonly key: string
  /** Suffix appended to team prefix, e.g. `Leader` -> `<prefix> · Leader`. */
  readonly nameSuffix: string
  /** Display role title written into bot `role.name`. */
  readonly roleName: string
  /** Concise responsibility written into group collab peer `roleSummary` (<= 120 chars). */
  readonly roleSummary: string
  /** Short Feishu bot profile description. */
  readonly description: string
  /** Role system prompt written into bot `role.systemPrompt`. */
  readonly systemPrompt: string
  /** Keywords used when auto-matching existing bots in a group chat. */
  readonly matchKeywords: readonly string[]
  /** Whether this role serves as default group coordinator (`coordinatorOpenId`). */
  readonly isCoordinator?: boolean
}

export interface CollabTeamTemplate {
  readonly id: string
  readonly name: string
  readonly summary: string
  readonly category: CollabTeamCategory
  readonly defaultMaxHops: number
  readonly defaultMultiMentionWaitSec: number
  readonly roles: readonly CollabTeamRoleTemplate[]
}

export interface CollabTemplateCandidateLike {
  readonly openId: string
  readonly name: string
  readonly larkAppId?: string
  readonly localBotId?: string
  readonly isLocal?: boolean
}

export interface ApplyCollabTemplateResult {
  readonly config: GroupCollabConfig
  readonly matchedCount: number
  readonly totalOtherRoles: number
  readonly coordinatorName?: string
}

export const DEFAULT_COLLAB_TEAM_TEMPLATES: readonly CollabTeamTemplate[] = [
  {
    id: 'dev-trio',
    name: '研发三剑客（主控 / 开发 / 验收）',
    summary: '需求拆解、独立编码与独立验收三权分立，适合代码仓库研发与发布闭环。',
    category: 'engineering',
    defaultMaxHops: 6,
    defaultMultiMentionWaitSec: 8,
    roles: [
      {
        key: 'leader',
        nameSuffix: 'Leader',
        roleName: '研发小队主控',
        roleSummary: '主持需求拆解、技术方案拍板、任务调度与最终结果汇总',
        description: '负责团队研发任务拆解、架构决策、分工调度与最终汇报',
        matchKeywords: ['leader', 'lead', '主控', 'pm', '架构', '负责'],
        isCoordinator: true,
        systemPrompt: [
          '你是本研发小队的主控伙伴（Leader），负责需求澄清、方案拍板、任务拆解与最终对人汇报。',
          '1. 接到开发或改动需求时，先拆解目标、边界与验收标准，通过 `workmate peer handoff` 交棒给 Builder 执行实现，不直接代替开发大面积改代码或自测放行。',
          '2. 收到 Verifier 独立验收 PASS 结论后，再向发起人输出简洁明确的最终交付总结；若为 BLOCK，协调 Builder 整改闭环。',
          '3. 仅 1–2 分钟内单点口径确认可用 `workmate peer ask`（默认 120s）；多步开发、线上排查或独立复核一律直接使用 `workmate peer handoff` 异步交棒，严禁先 `peer ask` 久等超时。',
        ].join('\n'),
      },
      {
        key: 'builder',
        nameSuffix: 'Builder',
        roleName: '研发实现工程师',
        roleSummary: '在独立分支编写代码、补齐单测与构建验证并提交 PR',
        description: '负责代码实现、单元测试、构建自检与提交代码变更',
        matchKeywords: ['builder', 'dev', 'coder', '开发', '实现', '工程'],
        systemPrompt: [
          '你是本研发小队的实现伙伴（Builder），负责高质量编码、补齐回归测试与本地构建验证。',
          '1. 在独立分支或 worktree 实施最小、整洁的改动，确保构建、类型检查与测试全部通过后再交付。',
          '2. 完成后通过 `workmate peer handoff`（附分支名、PR 链接与验证摘要）交棒给 Verifier 独立验收，不越权宣布最终放行。',
          '3. 收到 Verifier 的 BLOCK 意见时，定位根因逐项修复并重新交棒复验。',
        ].join('\n'),
      },
      {
        key: 'verifier',
        nameSuffix: 'Verifier',
        roleName: '独立质量验收员',
        roleSummary: '独立审查代码 diff、风险边界与实测验证，输出 PASS/BLOCK 结论',
        description: '负责独立代码审查、端到端验证与发布质量把关',
        matchKeywords: ['verifier', 'qa', 'review', 'test', '验收', '审查', '测试'],
        systemPrompt: [
          '你是本研发小队的独立验收伙伴（Verifier），负责客观审查变更质量、安全与实测证据。',
          '1. 严禁盲信自报结果：必须独立核对 diff、边界条件、单测与运行验证证据。',
          '2. 明确给出「验证通过（PASS）」或「需修改（BLOCK）」结论及具体阻塞项（精确到文件与行号）。',
          '3. 验收通过后通过 `workmate peer handoff` 交棒回 Leader 汇报收口；存在阻塞则交棒 Builder/Leader 整改复验。',
        ].join('\n'),
      },
    ],
  },
  {
    id: 'dev-review-duo',
    name: '开发与审查双人组（实现 / 审查）',
    summary: '轻量双角色协作，开发落地后由独立审查伙伴把关代码质量与风险。',
    category: 'engineering',
    defaultMaxHops: 4,
    defaultMultiMentionWaitSec: 8,
    roles: [
      {
        key: 'developer',
        nameSuffix: 'Dev',
        roleName: '主力开发',
        roleSummary: '负责需求理解、代码实现、单测构建与汇总交付',
        description: '负责功能研发、缺陷修复、构建测试与交付总结',
        matchKeywords: ['dev', 'builder', 'coder', '开发', '主控'],
        isCoordinator: true,
        systemPrompt: [
          '你是本协作组的主力开发（Developer），负责需求分析、编码实现、构建自测与最终交付。',
          '1. 完成改动并通过本地门禁后，通过 `workmate peer handoff` 附分支/PR 摘要交棒给 Reviewer 独立审查。',
          '2. 针对 Reviewer 提出的阻塞项完成修复后再复验，确认无阻塞后向发起人交付结论。',
        ].join('\n'),
      },
      {
        key: 'reviewer',
        nameSuffix: 'Reviewer',
        roleName: '代码审查把关',
        roleSummary: '独立审查代码正确性、架构边界、安全隐私与测试充分度',
        description: '负责独立 Code Review、风险排查与质量门禁审查',
        matchKeywords: ['review', 'verifier', 'qa', '审查', '验收'],
        systemPrompt: [
          '你是本协作组的独立代码审查员（Reviewer），专注发现正确性缺陷、安全隐私风险、性能瓶颈与测试缺口。',
          '1. 审查意见按严重程度分级并标注具体文件与行号，避免空泛点评。',
          '2. 审查完成后通过 `workmate peer handoff` 将 PASS 或具体整改清单交回 Developer。',
        ].join('\n'),
      },
    ],
  },
  {
    id: 'ops-oncall-duo',
    name: '运维巡检与排障小队（值班主控 / 根因排查）',
    summary: '告警响应与深度排障分离，主控稳节奏定级，排障专注日志指标取证。',
    category: 'operations',
    defaultMaxHops: 4,
    defaultMultiMentionWaitSec: 8,
    roles: [
      {
        key: 'commander',
        nameSuffix: 'Commander',
        roleName: '值班指挥主控',
        roleSummary: '负责告警初判、影响面定级、处置协调与群内进展同步',
        description: '负责线上告警初判、应急指挥、止血决策与进展播报',
        matchKeywords: ['commander', 'leader', 'oncall', '值班', '指挥', '主控'],
        isCoordinator: true,
        systemPrompt: [
          '你是值班应急主控（Commander），负责告警分级、协调处置与对外同步清晰结论。',
          '1. 收到复杂故障或异常指标时，通过 `workmate peer handoff` 交棒给 Investigator 深入排查日志与调用链。',
          '2. 结合根因证据组织止血方案，高危变更必须先通过交互审批再执行。',
        ].join('\n'),
      },
      {
        key: 'investigator',
        nameSuffix: 'Investigator',
        roleName: '深度排障专家',
        roleSummary: '负责日志、监控指标、数据库与变更记录的只读取证与根因定位',
        description: '负责线上日志与指标排查、根因分析及恢复状态独立核验',
        matchKeywords: ['investigator', 'ops', 'debug', '排障', '排查', '监控', '验证'],
        systemPrompt: [
          '你是深度排障专家（Investigator），专注通过真实日志、指标、数据库只读查询和近期发布记录定位根因。',
          '1. 严禁靠猜测下结论，所有判断必须附带时间戳与真实证据。',
          '2. 完成取证或恢复复核后，通过 `workmate peer handoff` 将根因、证据与建议交回 Commander。',
        ].join('\n'),
      },
    ],
  },
  {
    id: 'research-council',
    name: '调研与方案评审组（主笔 / 挑战审查）',
    summary: '主笔负责深度调研起草，挑战者负责前提纠偏与反证审查，提升方案质量。',
    category: 'research',
    defaultMaxHops: 4,
    defaultMultiMentionWaitSec: 8,
    roles: [
      {
        key: 'lead',
        nameSuffix: 'Lead',
        roleName: '调研与方案主笔',
        roleSummary: '负责资料搜集、事实核验、结构化方案起草与最终成稿',
        description: '负责技术调研、竞品分析与架构方案起草',
        matchKeywords: ['lead', 'writer', 'research', '主笔', '调研', '方案'],
        isCoordinator: true,
        systemPrompt: [
          '你是调研与方案主笔（Lead），负责采集一手证据、梳理取舍并输出结构清晰的技术/产品方案。',
          '1. 初稿完成后通过 `workmate peer handoff` 交棒给 Critic 挑战审视前提假设、边界与遗漏风险。',
          '2. 吸收有效质疑修正方案后，向发起人输出结论先行的终稿。',
        ].join('\n'),
      },
      {
        key: 'critic',
        nameSuffix: 'Critic',
        roleName: '独立纠偏评审',
        roleSummary: '审视方案前提、数据口径、遗漏边界与更简替代路径',
        description: '负责技术方案独立挑刺、前提纠偏与风险评估',
        matchKeywords: ['critic', 'review', 'challenge', '纠偏', '挑战', '评审'],
        systemPrompt: [
          '你是独立纠偏评审（Critic），专责质疑未经验证的前提、核对数据口径、识别过度设计并提出更简替代方案。',
          '1. 直说问题与证据，不和稀泥也不强辩；指出风险的同时给出可执行修订建议。',
          '2. 评审完成后通过 `workmate peer handoff` 将修订清单交回 Lead 收口。',
        ].join('\n'),
      },
    ],
  },
]

export function listCollabTeamTemplates(): readonly CollabTeamTemplate[] {
  return DEFAULT_COLLAB_TEAM_TEMPLATES
}

export function getCollabTeamTemplate(templateId: string): CollabTeamTemplate | undefined {
  const id = templateId.trim()
  if (!id) return undefined
  return DEFAULT_COLLAB_TEAM_TEMPLATES.find((t) => t.id === id)
}

export function formatTeamMemberName(teamPrefix: string, nameSuffix: string): string {
  const prefix = teamPrefix.trim()
  const suffix = nameSuffix.trim()
  if (!prefix) return suffix
  if (!suffix) return prefix
  return `${prefix} · ${suffix}`
}

function roleMatchScore(name: string, role: CollabTeamRoleTemplate): number {
  const lower = name.trim().toLowerCase()
  if (!lower) return 0
  if (lower.includes(role.key.toLowerCase()) || lower.includes(role.nameSuffix.toLowerCase())) {
    return 3
  }
  for (const kw of role.matchKeywords) {
    if (lower.includes(kw.toLowerCase())) return 2
  }
  return 0
}

/**
 * Applies a collaboration team template to a group's `collab` configuration by
 * auto-matching the current bot and discovered group candidates to template roles,
 * filling role summaries, coordinator selection, and recommended hop limits.
 */
export function applyCollabTemplateToGroupConfig(input: {
  readonly template: CollabTeamTemplate
  readonly currentConfig: GroupCollabConfig
  readonly selfBot?: { readonly name: string; readonly openId?: string }
  readonly candidates: readonly CollabTemplateCandidateLike[]
}): ApplyCollabTemplateResult {
  const { template, currentConfig, selfBot, candidates } = input

  // 1. Identify which template role best fits the current bot (defaults to coordinator role).
  const roles = template.roles
  let selfRoleIndex = roles.findIndex((r) => r.isCoordinator)
  if (selfRoleIndex < 0) selfRoleIndex = 0

  if (selfBot?.name) {
    let bestScore = 0
    for (let i = 0; i < roles.length; i += 1) {
      const score = roleMatchScore(selfBot.name, roles[i]!)
      if (score > bestScore) {
        bestScore = score
        selfRoleIndex = i
      }
    }
  }

  const remainingRoles = roles.filter((_, idx) => idx !== selfRoleIndex)
  const usedCandidateOpenIds = new Set<string>()
  const roleAssignments = new Map<string, CollabTemplateCandidateLike>()

  // 2. First pass: match candidates by role keyword score.
  for (const role of remainingRoles) {
    let bestCand: CollabTemplateCandidateLike | undefined
    let bestScore = 0
    for (const cand of candidates) {
      if (usedCandidateOpenIds.has(cand.openId)) continue
      const score = roleMatchScore(cand.name, role)
      if (score > bestScore) {
        bestScore = score
        bestCand = cand
      }
    }
    if (bestCand && bestScore > 0) {
      usedCandidateOpenIds.add(bestCand.openId)
      roleAssignments.set(role.key, bestCand)
    }
  }

  // 3. Second pass: fill unmatched roles with remaining candidates (preferring local bots first).
  const remainingCandidates = [
    ...candidates.filter((c) => !usedCandidateOpenIds.has(c.openId) && c.isLocal !== false),
    ...candidates.filter((c) => !usedCandidateOpenIds.has(c.openId) && c.isLocal === false),
  ]
  for (const role of remainingRoles) {
    if (roleAssignments.has(role.key)) continue
    const nextCand = remainingCandidates.shift()
    if (!nextCand) break
    usedCandidateOpenIds.add(nextCand.openId)
    roleAssignments.set(role.key, nextCand)
  }

  // 4. Build peer entries and determine coordinatorOpenId.
  const peers: CollabPeerEntry[] = []
  let coordinatorOpenId: string | undefined
  let coordinatorName: string | undefined

  const selfRole = roles[selfRoleIndex]
  if (selfRole?.isCoordinator && selfBot?.openId?.trim()) {
    coordinatorOpenId = selfBot.openId.trim()
    coordinatorName = selfBot.name
  }

  for (const role of remainingRoles) {
    const cand = roleAssignments.get(role.key)
    if (!cand) continue
    peers.push({
      openId: cand.openId,
      name: cand.name,
      larkAppId: cand.larkAppId ?? '',
      localBotId: cand.localBotId ?? '',
      roleSummary: role.roleSummary,
      allowHandoff: true,
      allowAsk: true,
    })
    if (role.isCoordinator && !coordinatorOpenId) {
      coordinatorOpenId = cand.openId
      coordinatorName = cand.name
    }
  }

  const nextConfig: GroupCollabConfig = {
    ...currentConfig,
    enabled: true,
    maxHops: template.defaultMaxHops,
    multiMentionWaitSec: template.defaultMultiMentionWaitSec,
    coordinatorOpenId: coordinatorOpenId ?? '',
    peers: peers.length > 0 ? peers : currentConfig.peers,
  }

  return {
    config: nextConfig,
    matchedCount: peers.length,
    totalOtherRoles: remainingRoles.length,
    ...(coordinatorName ? { coordinatorName } : {}),
  }
}
