import { useLayoutEffect, useState } from 'react'
import type { Assumptions, LiveAnswer } from '@workmate/live'
import { assumptions, type Handover } from './scenario.js'

interface Selection {
  values: Assumptions
  undo: Assumptions[]
  cursor: number
  pane?: 'history' | 'handover'
  draft: Handover
}

export interface SelectionProps {
  answer: LiveAnswer
  identity: string
  revision?: string
}

interface Attempt {
  turn: number
  step: number
  attempt: number
  answer: LiveAnswer
}

// Use validated fields in stable order. A reordered JSON object still describes the same plan.
export function selectionIdentity(sessionId: string, { turn, step, attempt, answer }: Attempt) {
  const { scope, at, backlog, perGroup } = answer.plan
  return JSON.stringify([sessionId, turn, step, attempt, scope, at, backlog, perGroup, assumptions(answer.plan)])
}

// The first matching final revision consumes the preview. Recent drafts live only in this tab.
const selections = new Map<string, Selection>()
export function useSelection({ identity, revision, answer }: SelectionProps) {
  const key = JSON.stringify([identity, revision])
  const preview = JSON.stringify([identity, null])
  const [state, set] = useState<Selection>(() => selections.get(key) ?? selections.get(preview) ?? {
    values: assumptions(answer.plan), cursor: 0, undo: [],
    draft: { audience: '值班同学', recipient: '', note: '' },
  })
  useLayoutEffect(() => {
    if (revision) selections.delete(preview)
    selections.delete(key)
    selections.set(key, state)
    if (selections.size > 32) selections.delete(selections.keys().next().value!)
  }, [key, preview, revision, state])
  return [state, set] as const
}
