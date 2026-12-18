import type { LarkAskUserAnswerItem } from '@workmate/channel-lark'
import { bodyRecord, ok, type LarkRouteDefinition } from './router.js'

export const questionRoutes: readonly LarkRouteDefinition[] = [
  {
    method: 'GET',
    pattern: '/questions',
    policy: 'ops_read',
    handler: ({ manager }) =>
      ok({
        ok: true,
        pending: manager.questions.listPending(),
        recent: manager.questions.listRecent(20),
      }),
  },
  {
    method: 'POST',
    pattern: '/questions/:id/answer',
    policy: 'console_admin',
    deniedError: '仅控制台 Owner、本机宿主机终端或已授权管理员 CLI 可回复交互提问',
    handler: ({ manager, params, request, auth }) => {
      const questionId = (params.id ?? '').trim()
      if (auth.isAdminCliSession && auth.adminCli) {
        const pending = manager.questions
          .listPending()
          .find((item) => item.id === questionId)
        if (pending && pending.sessionId === auth.adminCli.sessionId) {
          return ok(
            {
              ok: false,
              code: 'admin_cli_self_answer_forbidden',
              error:
                '安全限制：禁止通过会话内 CLI 自行回答当前会话挂起的交互提问，请由人类在飞书卡片或 Web 控制台回复',
            },
            403,
          )
        }
      }
      const body = bodyRecord(request.body) as {
        skip?: unknown
        answers?: unknown
      }
      const answers = Array.isArray(body.answers)
        ? (body.answers as LarkAskUserAnswerItem[])
        : undefined
      const operatorLabel = auth.isOwnerWebSession
        ? '控制台 Owner'
        : auth.isHostOperator
          ? '宿主机终端'
          : '管理员 CLI'
      const res = manager.questions.answerFromOwnerWeb(
        questionId,
        {
          ...(body.skip === true ? { skip: true } : {}),
          ...(answers ? { answers } : {}),
        },
        operatorLabel,
      )
      if (!res.ok) {
        return ok({ ok: false, error: res.error ?? '提交回答失败' }, 400)
      }
      return ok({
        ok: true,
        item: res.item,
        pending: manager.questions.listPending(),
      })
    },
  },
]
