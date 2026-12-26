import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import type { LiveAction } from '@workmate/live'
import { validateView } from './view.js'

// Source-based tests and installed standalone bundles resolve the same built worker.
const worker = fileURLToPath(new URL(import.meta.url.endsWith('/sandbox.ts')
  ? '../../../../dist/live-worker.cjs' : './live-worker.cjs', import.meta.url))
let running = 0

export async function evaluateLive(program: string, state: object, action?: LiveAction, signal?: AbortSignal,
  mode: 'initial' | 'restore' = 'initial') {
  signal?.throwIfAborted()
  if (running >= 4 || !program || program.length > 16384) throw Error('Live program unavailable')
  running++
  try {
    const result = await new Promise<string>((resolve, reject) => {
      const child = execFile(process.execPath, [
        '--permission', '--allow-fs-read=' + worker, '--max-old-space-size=48', worker,
      ], {
        env: {}, cwd: '/', timeout: 1500, killSignal: 'SIGKILL', maxBuffer: 65536, signal,
        encoding: 'utf8', windowsHide: true,
      }, (err, stdout) => err ? reject(Error('Live execution failed')) : resolve(stdout))
      child.stdin!.on('error', reject)
      child.stdin!.end(JSON.stringify({ program, state, action }))
    })
    const data = JSON.parse(result)
    if (!data.state || typeof data.state !== 'object' || Array.isArray(data.state) ||
        JSON.stringify(data.state).length > 8192) throw Error('Invalid Live state')
    return { state: data.state as object, tree: validateView(data.tree, !action && mode === 'initial') }
  } finally {
    running--
  }
}
