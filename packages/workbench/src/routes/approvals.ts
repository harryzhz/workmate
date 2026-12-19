import { bodyRecord, ok, type LarkRouteDefinition } from './router.js'

export const approvalRoutes: readonly LarkRouteDefinition[] = [
  {
    method: 'GET',
    pattern: '/approvals',
    policy: 'ops_read',
    handler: ({ manager }) =>
      ok({
        ok: true,
        pending: manager.approvals.listPending(),
        recent: manager.approvals.listRecent(20),
      }),
  },
  {
    method: 'POST',
    pattern: '/approvals/:id/decide',
    policy: 'console_admin',
    deniedError: '仅控制台 Owner 或本机宿主机终端可审批高危操作',
    handler: ({ manager, params, request, auth }) => {
      const approvalId = (params.id ?? '').trim()
      if (auth.isAdminCliSession) {
        return ok(
          {
            ok: false,
            code: 'admin_cli_approval_decide_forbidden',
            error:
              '安全限制：禁止会话内 LLM 通过 CLI 代人类审批任何高危操作单；请由人类在飞书交互审批卡片、Web 控制台或宿主机终端确认',
          },
          403,
        )
      }
      const body = bodyRecord(request.body)
      const operatorLabel = auth.isOwnerWebSession ? '控制台 Owner' : '宿主机终端'
      const res = manager.approvals.decideFromOwnerWeb(approvalId, body.decision, operatorLabel)
      if (!res.ok) {
        return ok({ ok: false, error: res.error ?? '审批失败' }, 400)
      }
      return ok({
        ok: true,
        item: res.item,
        pending: manager.approvals.listPending(),
      })
    },
  },
]
