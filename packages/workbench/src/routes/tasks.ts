import { isTopicStatus } from '@workmate/channel-lark'
import type { TaskQuery } from '../storage/task-query.js'
import { taskBadge, taskPage } from '../topics/task-service.js'
import { ok, type LarkRouteDefinition } from './router.js'

function parseTaskQuery(params: URLSearchParams): TaskQuery {
  const pageNumber = (key: string) => {
    const n = Number(params.get(key))
    return Number.isSafeInteger(n) && n >= 0 ? n : 0
  }
  const status = params.get('status')
  return {
    view: params.get('view') === 'list' ? 'list' : 'board',
    status: isTopicStatus(status) ? status : undefined,
    q: params.get('q')?.trim(), source: params.get('source')?.trim(),
    botId: params.get('botId')?.trim(), selectedId: params.get('selectedId')?.trim(),
    offset: pageNumber('offset'), limit: Math.min(100, pageNumber('limit') || 30),
    offsets: {
      waiting: pageNumber('waitingOffset'),
      active: pageNumber('activeOffset'),
      done: pageNumber('doneOffset'),
    },
  }
}

export const taskRoutes: readonly LarkRouteDefinition[] = [
  {
    method: 'GET',
    pattern: '/tasks/badge',
    policy: 'owner',
    handler: ({ manager }) => ok({ ok: true, waiting: taskBadge(manager) }),
  },
  {
    method: 'GET',
    pattern: '/tasks',
    policy: 'owner',
    handler: ({ manager, url }) => ok({ ok: true, ...taskPage(manager, parseTaskQuery(url.searchParams)) }),
  },
]
