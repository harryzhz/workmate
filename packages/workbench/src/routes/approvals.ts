import { isProtectedAdminApprovalTool } from './admin-cli-guard.js'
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
    deniedError: '仅控制台 Owner、本机宿主机终端或已授权管理员 CLI 可审批高危操作',
    handler: ({ manager, params, request, auth }) => {
      const approvalId = (params.id ?? '').trim()
      if (auth.isAdminCliSession && auth.adminCli) {
        const pending = manager.approvals
          .listPending()
          .find((item) => item.id === approvalId)
        if (
          pending &&
          (pending.sessionId === auth.adminCli.sessionId ||
            isProtectedAdminApprovalTool(pending.toolName))
        ) {
          return ok(
            {
              ok: false,
              code: 'admin_cli_self_approval_forbidden',
              error:
                '安全限制：禁止通过会话内 CLI 审批当前会话自身发起的审批单，或任何控制台管理/身份插件高危审批单，请在飞书审批卡片或 Web 控制台确认',
            },
            403,
          )
        }
      }
      const body = bodyRecord(request.body)
      const operatorLabel = auth.isOwnerWebSession
        ? '控制台 Owner'
        : auth.isHostOperator
          ? '宿主机终端'
          : '管理员 CLI'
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
