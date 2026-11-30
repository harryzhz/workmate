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
    policy: 'owner',
    deniedError: '仅控制台 Owner 可在网页端直接回复交互提问',
    handler: ({ manager, params, request }) => {
      const body = bodyRecord(request.body) as {
        skip?: unknown
        answers?: unknown
      }
      const answers = Array.isArray(body.answers)
        ? (body.answers as LarkAskUserAnswerItem[])
        : undefined
      const res = manager.questions.answerFromOwnerWeb(params.id ?? '', {
        ...(body.skip === true ? { skip: true } : {}),
        ...(answers ? { answers } : {}),
      })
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
