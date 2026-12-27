import { AnswerRepository } from '../src/live/repository.js'
import type { BridgeDatabase } from '../src/storage/database.js'

// Use the real publication and receipt metadata, with the previous release's stored payload.
export function legacyAnswer(db: BridgeDatabase, id: string, overrides: Record<string, unknown> = {}) {
  const answer = new AnswerRepository(db).read(id)
  if (answer?.format !== 'html-sandbox-v1') throw Error('Expected a confirmed sandbox page')
  const { format: _format, html: _html, ...scope } = answer
  const label = '第' + scope.seq + '题'
  const saved = JSON.stringify({
    ...scope, revision: 1, state: { n: scope.seq }, summary: '原会话私有摘要',
    program: 'function view(){throw Error("legacy program must not run")}',
    tree: { tag: 'button', children: [label], style: {}, attrs: {},
      control: { kind: 'button', id: 'go', label, disabled: false } },
    ...overrides,
  })
  db.prepare('UPDATE live_answers SET payload=?, revision=1 WHERE id=?').run(saved, id)
  return saved
}
