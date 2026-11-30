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
    policy: 'owner',
    deniedError: '仅控制台 Owner 可在网页端直接审批高危操作',
    handler: ({ manager, params, request }) => {
      const body = bodyRecord(request.body)
      const res = manager.approvals.decideFromOwnerWeb(params.id ?? '', body.decision)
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
