import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => {
  const stub = () => null
  return new Proxy(
    {},
    {
      get: (_target, prop) => {
        if (prop === '__esModule') return true
        if (prop === 'then' || typeof prop === 'symbol') return undefined
        return stub
      },
    },
  )
})

import { bridgeApi, configureBridgeTransport } from '../src/api.js'
import type { MemoryEntry, MemorySemanticEdge } from '../src/types.js'
import {
  buildSimNodes,
  GRAPH_PHYSICS_SLEEP_ALPHA,
  renderGraphFrame,
  shouldKeepGraphRafRunning,
  type GraphCamera,
  type GraphThemePalette,
} from '../src/views/memory-graph-engine.js'
import {
  buildMemoryGraph,
  DEFAULT_MEMORY_GRAPH_SETTINGS,
} from '../src/views/memory-graph-model.js'
import {
  clearMemoryDataCachesForTest,
  computeMemoryGraphSnapshotSignature,
  computeMemoryListSnapshotSignature,
  MAX_MEMORY_LIST_REFRESH_LIMIT,
  MEMORY_LIST_PAGE_SIZE,
  prefetchMemories,
  resolveSilentListRefreshLimit,
  selectScopedGraphSnapshot,
} from '../src/views/use-memory-data.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const uiRootDir = resolve(__dirname, '..')

function makeEntry(overrides: Partial<MemoryEntry> & Pick<MemoryEntry, 'id' | 'title'>): MemoryEntry {
  return {
    botId: 'bot-a',
    scope: 'chat',
    scopeId: 'oc_team_alpha',
    type: 'project',
    content: '默认测试记忆正文内容',
    tags: [],
    confidence: 'high',
    pinned: false,
    status: 'active',
    createdAtMs: 1000,
    updatedAtMs: 2000,
    lastVerifiedAtMs: 3000,
    recallCount: 0,
    ...overrides,
  }
}

function collectSourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    const st = statSync(full)
    if (st.isDirectory()) {
      out.push(...collectSourceFiles(full))
    } else if (/\.(?:ts|tsx|js|mjs)$/.test(name)) {
      out.push(full)
    }
  }
  return out
}

function makeStubCanvasContext(): CanvasRenderingContext2D {
  const noop = () => {}
  return {
    save: noop,
    restore: noop,
    setTransform: noop,
    clearRect: noop,
    beginPath: noop,
    moveTo: noop,
    lineTo: noop,
    closePath: noop,
    stroke: noop,
    fill: noop,
    arc: noop,
    setLineDash: noop,
    strokeText: noop,
    fillText: noop,
    measureText: (text: string) => ({ width: text.length * 7 }),
    createRadialGradient: () => ({ addColorStop: noop }),
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineJoin: 'round',
    globalAlpha: 1,
    font: '',
    textAlign: 'center',
    textBaseline: 'middle',
  } as unknown as CanvasRenderingContext2D
}

const STUB_PALETTE: GraphThemePalette = {
  isDark: false,
  canvasBg: [255, 255, 255],
  accent: [124, 92, 255],
  tagNode: [120, 130, 145],
  labelPrimary: [20, 23, 31],
  labelSecondary: [75, 85, 99],
  labelTertiary: [140, 149, 166],
  fontFamily: 'sans-serif',
  types: {
    feedback: [217, 119, 6],
    user: [59, 102, 245],
    project: [22, 163, 74],
    reference: [124, 92, 255],
  },
}

afterEach(() => {
  configureBridgeTransport(undefined)
  clearMemoryDataCachesForTest()
  vi.restoreAllMocks()
})

describe('PR-2B UI: authoritative semanticEdges DTO, polling stability, RAF sleep & zero channel-lark boundary', () => {
  it('enforces zero @workmate/channel-lark imports and zero residual client TF-IDF in packages/ui', () => {
    const pkgJson = readFileSync(join(uiRootDir, 'package.json'), 'utf8')
    expect(pkgJson).not.toContain('@workmate/channel-lark')

    const srcFiles = collectSourceFiles(join(uiRootDir, 'src'))
    expect(srcFiles.length).toBeGreaterThan(0)
    for (const file of srcFiles) {
      const text = readFileSync(file, 'utf8')
      expect(text, `Forbidden channel-lark import in ${file}`).not.toContain('@workmate/channel-lark')
      expect(text, `Residual client TF-IDF extractLexicalTerms in ${file}`).not.toContain('extractLexicalTerms')
      expect(text, `Residual client TF-IDF appendSemanticBridges in ${file}`).not.toContain('appendSemanticBridges')
      expect(text, `Residual client TF-IDF LEXICAL_STOP_WORDS in ${file}`).not.toContain('LEXICAL_STOP_WORDS')
    }
  })

  it('consumes backend semanticEdges DTO cleanly, skips missing/superseded pairs, and passes includeSemanticEdges=1', async () => {
    const e1 = makeEntry({ id: 'mem-1', title: '共享记忆安全三元组规范', content: '群聊与工作区严格隔离' })
    const e2 = makeEntry({ id: 'mem-2', title: '共享记忆三元组审计清单', content: '群聊与工作区隔离复核' })
    const e3 = makeEntry({
      id: 'mem-3',
      title: '旧版共享方案',
      status: 'superseded',
      supersededBy: 'mem-1',
    })

    const dtoEdges: MemorySemanticEdge[] = [
      {
        source: 'mem-1',
        target: 'mem-2',
        weight: 0.58,
        sharedTerms: ['共享', '三元组'],
        reason: '语义相近 · 共享 / 三元组',
      },
      // Should be ignored because mem-3 supersedes mem-1
      {
        source: 'mem-3',
        target: 'mem-1',
        weight: 0.75,
        sharedTerms: ['共享'],
        reason: '语义相近 · 共享',
      },
      // Should be ignored because mem-missing is not present in visible entries
      {
        source: 'mem-1',
        target: 'mem-missing',
        weight: 0.66,
        sharedTerms: ['共享'],
        reason: '语义相近 · 共享',
      },
    ]

    const graph = buildMemoryGraph([e1, e2, e3], {
      ...DEFAULT_MEMORY_GRAPH_SETTINGS,
      semanticEdges: dtoEdges,
    })
    const semanticEdges = graph.edges.filter((edge) => edge.kind === 'semantic')
    expect(semanticEdges).toHaveLength(1)
    expect(semanticEdges[0]).toMatchObject({
      source: 'mem-1',
      target: 'mem-2',
      reason: '语义相近 · 共享 / 三元组',
    })

    // Disabling showSemantic hides DTO semantic edges cleanly
    const hiddenSemGraph = buildMemoryGraph([e1, e2, e3], {
      ...DEFAULT_MEMORY_GRAPH_SETTINGS,
      showSemantic: false,
      semanticEdges: dtoEdges,
    })
    expect(hiddenSemGraph.edges.some((edge) => edge.kind === 'semantic')).toBe(false)

    // Verify bridgeApi.memories and prefetchMemories both request includeSemanticEdges=1
    const paths: string[] = []
    const rpc = {
      call: vi.fn(async (_channel: string, _endpoint: string, payload: unknown) => {
        const req = payload as { method: string; path: string }
        paths.push(req.path)
        if (req.path.startsWith('/memory/facets')) {
          return {
            ok: true as const,
            value: {
              ok: true,
              facets: {
                totalCount: 2,
                activeCount: 2,
                pinnedCount: 0,
                historyCount: 0,
                historyCounts: { superseded: 0, archived: 0 },
                typeCounts: { feedback: 0, user: 0, project: 2, reference: 0 },
                scopes: { globalCount: 0, workspaceTotal: 0, workspaces: [], chatTotal: 2, chats: [] },
                topTags: [],
              },
            },
          }
        }
        return {
          ok: true as const,
          value: {
            ok: true,
            entries: [e1, e2],
            semanticEdges: [dtoEdges[0]],
            total: 2,
          },
        }
      }),
    }
    configureBridgeTransport(rpc)

    const res = await bridgeApi.memories({ botId: 'bot-a', status: 'all', limit: 300, includeSemanticEdges: true })
    expect(paths[0]).toContain('includeSemanticEdges=1')
    expect(res.semanticEdges).toHaveLength(1)

    await prefetchMemories('bot-a')
    expect(paths.some((p) => p.includes('/memory?') && p.includes('includeSemanticEdges=1'))).toBe(true)
  })

  it('preserves paginated list length on 12s silent refresh and detects unchanged graph/list snapshots deterministically', () => {
    // 200 loaded entries must stay at limit=200 (never truncated back to MEMORY_LIST_PAGE_SIZE=100)
    expect(resolveSilentListRefreshLimit(50)).toBe(MEMORY_LIST_PAGE_SIZE)
    expect(resolveSilentListRefreshLimit(200)).toBe(200)
    expect(resolveSilentListRefreshLimit(999)).toBe(MAX_MEMORY_LIST_REFRESH_LIMIT)

    const baseEntries = [
      makeEntry({ id: 'mem-1', title: '共享策略 A', updatedAtMs: 1000, lastVerifiedAtMs: 2000 }),
      makeEntry({
        id: 'mem-2',
        botId: 'bot-b',
        ownerBotId: 'bot-b',
        ownerBotName: '队友 B',
        isSharedFromPeer: true,
        title: '共享策略 B',
        updatedAtMs: 1500,
        lastVerifiedAtMs: 2500,
      }),
    ]
    const baseEdges: MemorySemanticEdge[] = [
      { source: 'mem-1', target: 'mem-2', weight: 0.5, sharedTerms: ['共享'], reason: '语义相近 · 共享' },
    ]

    // Deep-cloned identical payload produces identical snapshot signatures -> skips setState & camera reset
    const clonedEntries = baseEntries.map((e) => ({ ...e, tags: [...e.tags] }))
    const clonedEdges = baseEdges.map((edge) => ({ ...edge, sharedTerms: [...edge.sharedTerms] }))
    expect(computeMemoryGraphSnapshotSignature(baseEntries, baseEdges)).toBe(
      computeMemoryGraphSnapshotSignature(clonedEntries, clonedEdges),
    )
    expect(computeMemoryListSnapshotSignature(baseEntries, 200, true)).toBe(
      computeMemoryListSnapshotSignature(clonedEntries, 200, true),
    )

    // Any real change (updatedAtMs, recallCount, semantic edge weight, or total count) invalidates signature
    const mutatedEntries = [
      { ...baseEntries[0]!, recallCount: 1 },
      baseEntries[1]!,
    ]
    expect(computeMemoryGraphSnapshotSignature(baseEntries, baseEdges)).not.toBe(
      computeMemoryGraphSnapshotSignature(mutatedEntries, baseEdges),
    )
    expect(computeMemoryListSnapshotSignature(baseEntries, 200, true)).not.toBe(
      computeMemoryListSnapshotSignature(baseEntries, 201, true),
    )
    expect(computeMemoryGraphSnapshotSignature(baseEntries, baseEdges)).not.toBe(
      computeMemoryGraphSnapshotSignature(baseEntries, []),
    )
  })

  it('sleeps RAF at 0fps once physics, camera glide, and node animations settle, and halts immediately when hidden', () => {
    const entries = [
      makeEntry({ id: 'mem-1', title: '节点一', tags: ['shared'] }),
      makeEntry({ id: 'mem-2', title: '节点二', tags: ['shared'] }),
    ]
    const graph = buildMemoryGraph(entries, DEFAULT_MEMORY_GRAPH_SETTINGS)
    const simNodes = buildSimNodes(graph)
    const camera: GraphCamera = { x: 0, y: 0, scale: 1, tx: 40, ty: -20, tScale: 1.1 }
    const ctx = makeStubCanvasContext()

    // Initial state has moving camera -> RAF stays active
    const first = renderGraphFrame({
      ctx,
      viewport: { width: 800, height: 500, dpr: 1 },
      palette: STUB_PALETTE,
      camera,
      settings: DEFAULT_MEMORY_GRAPH_SETTINGS,
      simNodes,
      graph,
      selectedId: null,
      hoveredId: null,
      groupFilter: null,
      searchMatches: null,
      draggingNodeId: null,
      sparks: [],
      birthRings: [],
      revealedIds: null,
      time: 0.016,
      dt: 0.016,
      reducedMotion: false,
    })
    expect(first.cameraMoving).toBe(true)
    expect(
      shouldKeepGraphRafRunning({
        hidden: false,
        hasNodes: true,
        alpha: 0,
        isDraggingNode: false,
        isPanning: false,
        cameraMoving: first.cameraMoving,
        hasActiveNodeAnimations: first.hasActiveNodeAnimations,
        timelapseActive: false,
        sparkCount: 0,
        birthRingCount: 0,
      }),
    ).toBe(true)

    // After finite convergence frames, camera & node animations snap cleanly to exact targets -> RAF sleeps (false)
    let latest = first
    for (let step = 0; step < 80; step++) {
      latest = renderGraphFrame({
        ctx,
        viewport: { width: 800, height: 500, dpr: 1 },
        palette: STUB_PALETTE,
        camera,
        settings: DEFAULT_MEMORY_GRAPH_SETTINGS,
        simNodes,
        graph,
        selectedId: null,
        hoveredId: null,
        groupFilter: null,
        searchMatches: null,
        draggingNodeId: null,
        sparks: [],
        birthRings: [],
        revealedIds: null,
        time: (step + 2) * 0.032,
        dt: 0.032,
        reducedMotion: false,
      })
    }
    expect(latest.cameraMoving).toBe(false)
    expect(latest.hasActiveNodeAnimations).toBe(false)
    expect(camera.x).toBe(camera.tx)
    expect(camera.y).toBe(camera.ty)
    expect(camera.scale).toBe(camera.tScale)

    const settledState = {
      hidden: false,
      hasNodes: true,
      alpha: GRAPH_PHYSICS_SLEEP_ALPHA * 0.5,
      isDraggingNode: false,
      isPanning: false,
      cameraMoving: latest.cameraMoving,
      hasActiveNodeAnimations: latest.hasActiveNodeAnimations,
      timelapseActive: false,
      sparkCount: 0,
      birthRingCount: 0,
    }
    expect(shouldKeepGraphRafRunning(settledState)).toBe(false)

    // Wakes immediately on interaction (dragging, panning, sparks, timelapse, or active physics)
    expect(shouldKeepGraphRafRunning({ ...settledState, isDraggingNode: true })).toBe(true)
    expect(shouldKeepGraphRafRunning({ ...settledState, isPanning: true })).toBe(true)
    expect(shouldKeepGraphRafRunning({ ...settledState, sparkCount: 1 })).toBe(true)
    expect(shouldKeepGraphRafRunning({ ...settledState, timelapseActive: true })).toBe(true)
    expect(shouldKeepGraphRafRunning({ ...settledState, alpha: 0.5 })).toBe(true)

    // Hidden tab MUST sleep immediately even when sparks/physics are active
    expect(
      shouldKeepGraphRafRunning({
        ...settledState,
        hidden: true,
        alpha: 0.9,
        sparkCount: 3,
        timelapseActive: true,
      }),
    ).toBe(false)
  })

  it('prevents cross-bot transition-frame leakage of isSharedFromPeer entries and binds perspective key on MemoryGraphView', () => {
    const botAEntries: MemoryEntry[] = [
      makeEntry({ id: 'mem-a1', botId: 'bot-a', title: 'Bot A 自有规范' }),
      makeEntry({
        id: 'mem-b-shared',
        botId: 'bot-b',
        ownerBotId: 'bot-b',
        ownerBotName: '霜月',
        isSharedFromPeer: true,
        title: 'Bot B 互信共享规范',
      }),
    ]
    const botAEdges: MemorySemanticEdge[] = [
      {
        source: 'mem-a1',
        target: 'mem-b-shared',
        weight: 0.52,
        sharedTerms: ['规范'],
        reason: '语义相近 · 规范',
      },
    ]

    // Matching perspective: exposes both own entries and mutually shared peer entries + semanticEdges
    const activeA = selectScopedGraphSnapshot({
      targetBotKey: 'bot-a',
      graphBotKey: 'bot-a',
      entries: botAEntries,
      semanticEdges: botAEdges,
    })
    expect(activeA.entries.map((e) => e.id)).toEqual(['mem-a1', 'mem-b-shared'])
    expect(activeA.semanticEdges).toHaveLength(1)

    // Transition frame switching from bot-a -> unrelated bot-c before bot-c fetch completes:
    // MUST return empty snapshot so bot-a's isSharedFromPeer entries NEVER flash in bot-c's graph
    const switchingToC = selectScopedGraphSnapshot({
      targetBotKey: 'bot-c',
      graphBotKey: 'bot-a',
      entries: botAEntries,
      semanticEdges: botAEdges,
    })
    expect(switchingToC.entries).toEqual([])
    expect(switchingToC.semanticEdges).toEqual([])

    // Cleared loading state (graphBotKey === '') also stays empty
    const loadingC = selectScopedGraphSnapshot({
      targetBotKey: 'bot-c',
      graphBotKey: '',
      entries: botAEntries,
      semanticEdges: botAEdges,
    })
    expect(loadingC.entries).toEqual([])
    expect(loadingC.semanticEdges).toEqual([])

    // Transition frame switching from bot-a -> __all__ stays empty until __all__ snapshot arrives
    expect(
      selectScopedGraphSnapshot({
        targetBotKey: '__all__',
        graphBotKey: 'bot-a',
        entries: botAEntries,
        semanticEdges: botAEdges,
      }).entries,
    ).toEqual([])
    expect(
      selectScopedGraphSnapshot({
        targetBotKey: '__all__',
        graphBotKey: '__all__',
        entries: botAEntries,
        semanticEdges: botAEdges,
      }).entries.map((e) => e.id),
    ).toEqual(['mem-a1', 'mem-b-shared'])

    // Verify MemoryView binds perspective key on <MemoryGraphView> so switching bots cleanly re-runs warmup + fitGraphCamera
    const memoryViewSrc = readFileSync(join(uiRootDir, 'src/views/MemoryView.tsx'), 'utf8')
    expect(memoryViewSrc).toMatch(/<MemoryGraphView\s+key=\{targetGraphBotKey\}/)
  })
})
