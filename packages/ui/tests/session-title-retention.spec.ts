import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  installSessionTitleRetention,
  type SessionListSnapshotLike,
  type SessionListStoreLike,
} from '../src/host-compat/session-title-retention.js'

function createFakeSessionListStore(initial: SessionListSnapshotLike): SessionListStoreLike {
  let state = initial
  return {
    getSnapshot: () => state,
    set(next) {
      state = next
    },
  }
}

describe('session title retention across reconnects & gateway heartbeat config', () => {
  it('retains last-known session titles when reconnect clears projectionStores before session/list returns', () => {
    const store = createFakeSessionListStore({
      ids: ['s1', 's2'],
      phase: 'ready',
      byId: {
        s1: {
          id: 's1',
          title: '排查自动重连问题',
          displayTitle: '排查自动重连问题',
          projectionValues: { title: '排查自动重连问题' },
        },
        s2: {
          id: 's2',
          displayTitle: 's2',
          projectionValues: {},
        },
      },
      projectionsBySession: {
        s1: { values: { title: '排查自动重连问题' }, state: 'idle', error: null },
        s2: { values: {}, state: 'idle', error: null },
      },
    })

    const dispose = installSessionTitleRetention({ sessions: { list: store } })

    // Simulate SessionManager.handleConnected() calling store.clear() before refreshList() finishes:
    // s1 momentarily loses title and has empty projection values.
    store.set!({
      ids: ['s1', 's2'],
      phase: 'ready',
      byId: {
        s1: {
          id: 's1',
          displayTitle: 'workmate',
          projectionValues: {},
        },
        s2: {
          id: 's2',
          displayTitle: 's2',
          projectionValues: {},
        },
      },
      projectionsBySession: {
        s1: { values: {}, state: 'idle', error: null },
        s2: { values: {}, state: 'idle', error: null },
      },
    })

    const duringReconnect = store.getSnapshot()
    expect(duringReconnect.byId?.s1?.title).toBe('排查自动重连问题')
    expect(duringReconnect.byId?.s1?.displayTitle).toBe('排查自动重连问题')
    // Brand-new untitled session remains untouched
    expect(duringReconnect.byId?.s2?.title).toBeUndefined()

    // Authoritative session/list returns with a renamed title -> replaces retained cache
    store.set!({
      ids: ['s1'],
      phase: 'ready',
      byId: {
        s1: {
          id: 's1',
          title: '新标题：网络心跳优化',
          displayTitle: '新标题：网络心跳优化',
          projectionValues: { title: '新标题：网络心跳优化' },
        },
      },
      projectionsBySession: {
        s1: { values: { title: '新标题：网络心跳优化' }, state: 'idle', error: null },
      },
    })

    expect(store.getSnapshot().byId?.s1?.title).toBe('新标题：网络心跳优化')

    // Dispose cleanly restores original store.set
    dispose()
    store.set!({
      ids: ['s1'],
      phase: 'ready',
      byId: {
        s1: { id: 's1', displayTitle: 'workmate', projectionValues: {} },
      },
      projectionsBySession: { s1: { values: {}, state: 'idle', error: null } },
    })
    expect(store.getSnapshot().byId?.s1?.title).toBeUndefined()
  })

  it('configures typert-gateway websocketHeartbeatIntervalMs >= 10000ms in cordis.patch.yml for remote network resilience', () => {
    const patchPath = resolve(import.meta.dirname, '../../../cordis.patch.yml')
    const raw = readFileSync(patchPath, 'utf8')
    expect(raw).toContain('id: typert-gateway')
    const match = raw.match(/websocketHeartbeatIntervalMs:\s*(\d+)/)
    expect(match).toBeTruthy()
    expect(Number(match![1])).toBeGreaterThanOrEqual(10_000)
  })
})
