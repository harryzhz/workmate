/** Stop only the current driver turn. The original session remains available for a later answer. */
export function createQuestionWait(parent: AbortSignal) {
  const pending = new AbortController()
  return {
    signal: AbortSignal.any([parent, pending.signal]),
    get deferred() {
      return pending.signal.aborted && !parent.aborted
    },
    async request<T>(ask: () => Promise<T>, cancelled: T): Promise<T> {
      try {
        return await ask()
      } catch (err) {
        if ((err as { code?: string })?.code !== 'ASK_PENDING') throw err
        pending.abort(err)
        return cancelled
      }
    },
  }
}

export const QUESTION_PENDING_NOTICE = '\n请在原提问卡片上回复，收到答案后继续处理。'
